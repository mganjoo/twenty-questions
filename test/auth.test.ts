import { describe, expect, it } from "vitest";
import { Sealer } from "../src/auth/seal";
import { type AuthDeps, readSession, returnPath } from "../src/auth/session";
import type { JevClient } from "../src/engine/jev";
import { ANSWERER_TIERS, FREE_PAIR, GUESSER_TIERS } from "../src/engine/models";
import { emptyUsage } from "../src/engine/types";
import { Caps } from "../src/relay/caps";
import { type GamesApi, type RelayDeps, handleApi, isConnectEnabled } from "../src/relay/handler";
import type { GameConfig } from "../src/server/runner";
import { FakeUpstream, type KeyTerms } from "./fake-upstream";

const FREE_GAME = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

const SITE = "https://tq.example";
const SECRET = "a".repeat(40);
const OLD_SECRET = "b".repeat(40);

const wikipedia = (async (url: string) => {
  const u = new URL(url);
  if (u.searchParams.get("prop") === "redirects") return Response.json({ query: { pages: [{ title: "Paris", ns: 0 }] } });
  return Response.json({ query: { pages: [{ title: "Paris", ns: 0, revisions: [{ revid: 7 }], extract: "Paris is the capital of France." }] } });
}) as unknown as typeof fetch;

const jev: JevClient = {
  async decide() {
    return { answers: { category: { type: "choice", choice: "place", confidence: 0.9, probabilities: {} } }, usage: emptyUsage() };
  },
};

// Plays the browser: keeps cookies per name and follows nothing by itself.
class Browser {
  jar = new Map<string, string>();
  take(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair!.indexOf("=");
      const name = pair!.slice(0, i);
      const value = pair!.slice(i + 1);
      if (/Max-Age=0\b/.test(c)) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return res;
  }
  get cookie() {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

async function setup(opts: { now?: () => number; sealer?: Sealer; extra?: Partial<RelayDeps> } = {}) {
  const fake = new FakeUpstream(opts.now);
  const auth: AuthDeps = {
    sealer: opts.sealer ?? (await Sealer.from(SECRET)),
    authUrl: "http://fake/auth",
    apiBase: "http://fake/openrouter",
    fetch: fake.fetch,
    now: opts.now,
  };
  const started: Array<{ config: GameConfig; key?: string }> = [];
  const resumed: Array<{ id: string; key?: string; owner?: string }> = [];
  const games: GamesApi = {
    start: async (config, key) => void started.push({ config, key }),
    // FREE_GAME stands in for a free game; any other id is a player's, and needs its owner.
    resume: async (id, key, owner) => (id === FREE_GAME || owner ? (resumed.push({ id, key, owner }), "ok") : "forbidden"),
    events: async () => new Response(""),
    // Games started here, plus FREE_GAME; mine like the runner's GameRun.access.
    access: async (id, owner) => {
      if (id === FREE_GAME) return { mine: true };
      const c = started.find((s) => s.config.id === id)?.config;
      return c ? { mine: c.payer.kind === "free" || (!!owner && c.payer.kind === "user" && c.payer.owner === owner) } : null;
    },
    finished: async () => null,
  };
  const caps = new Caps();
  const browser = new Browser();
  const responses: Response[] = [];
  const call = async (path: string, init: RequestInit & { origin?: string | null } = {}) => {
    const headers = new Headers(init.headers);
    if (browser.cookie) headers.set("Cookie", browser.cookie);
    const origin = init.origin === undefined ? SITE : init.origin;
    if (init.method === "POST" && origin) headers.set("Origin", origin);
    const res = await handleApi(new Request(`${SITE}${path}`, { ...init, headers }), "1.2.3.4", { caps, games, jev, auth, fetch: wikipedia, ...opts.extra });
    responses.push(res.clone());
    return browser.take(res);
  };
  // Connect → OpenRouter's consent page → callback. Returns where the callback sent us.
  const signIn = async (terms: KeyTerms = {}, tamper?: (callback: URL) => void, from?: string) => {
    fake.next = terms;
    const start = await call(from === undefined ? "/api/auth/start" : `/api/auth/start?${new URLSearchParams({ return: from })}`);
    const consent = await fake.fetch(start.headers.get("Location")!, { redirect: "manual" });
    const back = new URL(consent.headers.get("Location")!);
    tamper?.(back);
    const done = await call(back.pathname + back.search);
    return { start, done };
  };
  const me = async () => (await call("/api/auth/me")).json();
  const post = (path: string, body: unknown, origin?: string | null) => call(path, { method: "POST", body: JSON.stringify(body), origin });
  return { fake, auth, started, resumed, caps, browser, responses, call, signIn, me, post };
}

const issuedKey = (fake: FakeUpstream) => [...fake.keys.keys()].at(-1)!;

describe("sign-in", () => {
  it("asks OpenRouter for a $2, 1-day, labelled key with PKCE and state, and keeps it in a sealed cookie", async () => {
    const t = await setup();
    const { start, done } = await t.signIn();

    expect(start.status).toBe(302);
    const to = new URL(start.headers.get("Location")!);
    expect(to.origin + to.pathname).toBe("http://fake/auth");
    expect(Object.fromEntries(to.searchParams)).toMatchObject({
      callback_url: `${SITE}/api/auth/callback`,
      code_challenge_method: "S256",
      limit: "2",
      expiration: "1-day",
      key_label: "20 Questions",
    });
    expect(to.searchParams.get("state")).toMatch(/^[\w-]{40,}$/);
    expect(to.searchParams.get("code_challenge")).toMatch(/^[\w-]{43}$/);
    const pkce = start.headers.getSetCookie()[0]!;
    expect(pkce).toMatch(/^__Host-tq_pkce=.+; Max-Age=600; Path=\/; Secure; HttpOnly; SameSite=Lax$/);

    expect(done.status).toBe(302);
    expect(done.headers.get("Location")).toBe("/");
    const session = done.headers.getSetCookie().find((c) => c.startsWith("__Host-tq_session="))!;
    expect(session).toMatch(/; Max-Age=\d+; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
    expect(Number(session.match(/Max-Age=(\d+)/)![1])).toBeGreaterThan(86_000);
    expect(Number(session.match(/Max-Age=(\d+)/)![1])).toBeLessThanOrEqual(86_400);
    expect(t.browser.jar.has("__Host-tq_pkce")).toBe(false);

    const me = await t.me();
    expect(me).toEqual({ connected: true, limitRemaining: 2, expiresAt: expect.any(String) });
  });

  it("never hands the key to the browser", async () => {
    const t = await setup();
    await t.signIn();
    await t.me();
    await t.post("/api/games", { title: "Paris", reveal: true, guesser: "anthropic/claude-opus-5.5", answerer: FREE_PAIR.answerer });
    await t.post("/api/auth/signout", {});
    const key = issuedKey(t.fake);
    for (const r of t.responses) {
      expect(await r.clone().text()).not.toContain(key);
      for (const [, v] of r.headers) expect(v).not.toContain(key);
      expect(r.headers.get("Location") ?? "").not.toContain("sk-or");
    }
  });

  it("stays connected across a reload, until the key expires", async () => {
    let now = Date.UTC(2026, 10, 29, 12);
    const t = await setup({ now: () => now });
    await t.signIn();
    expect((await t.me()).connected).toBe(true);
    now += 23 * 3600_000;
    expect((await t.me()).connected).toBe(true);
    now += 2 * 3600_000;
    expect(await t.me()).toMatchObject({ connected: false });
  });

  it("rejects a callback whose state doesn't match", async () => {
    const t = await setup();
    const { done } = await t.signIn({}, (u) => u.searchParams.set("state", "forged"));
    expect(done.headers.get("Location")).toBe("/?connect=bad_state");
    expect(t.browser.jar.has("__Host-tq_session")).toBe(false);
    expect(t.fake.keys.size).toBe(0);
  });

  it("rejects a callback without the PKCE cookie that started it", async () => {
    const t = await setup();
    const { done } = await t.signIn({}, () => t.browser.jar.clear());
    expect(done.headers.get("Location")).toBe("/?connect=bad_state");
    expect(t.browser.jar.has("__Host-tq_session")).toBe(false);
  });

  it("rejects a key with no spending limit", async () => {
    const t = await setup();
    const { done } = await t.signIn({ limit: null });
    expect(done.headers.get("Location")).toBe("/?connect=needs_limit");
    expect(t.browser.jar.has("__Host-tq_session")).toBe(false);
    expect((await t.me()).connected).toBe(false);
  });

  it("rejects a key with no expiry", async () => {
    const t = await setup();
    const { done } = await t.signIn({ expiresAt: null });
    expect(done.headers.get("Location")).toBe("/?connect=needs_limit");
    expect(t.browser.jar.has("__Host-tq_session")).toBe(false);
  });

  it("goes back to the page sign-in started from", async () => {
    const t = await setup();
    const { done } = await t.signIn({}, undefined, "/?c=place&q=eiff&g=a&a=b");
    expect(done.headers.get("Location")).toBe("/?c=place&q=eiff&g=a&a=b");
    expect((await t.me()).connected).toBe(true);
    const debug = await setup();
    expect((await debug.signIn({}, undefined, "/debug/g1")).done.headers.get("Location")).toBe("/debug/g1");
  });

  it("keeps the page on a failed sign-in too", async () => {
    const t = await setup();
    const { done } = await t.signIn({ limit: null }, undefined, "/?c=food");
    expect(done.headers.get("Location")).toBe("/?connect=needs_limit&c=food");
    const debug = await setup();
    expect((await debug.signIn({ limit: null }, undefined, "/debug/g1")).done.headers.get("Location")).toBe("/debug/g1?connect=needs_limit");
  });

  it("only ever returns to a path on this site", async () => {
    for (const from of ["https://evil.example", "//evil.example", "/\\evil.example", "#/", "#/debug", "evil", "", "/a\nb", `/${"x".repeat(1000)}`]) {
      const t = await setup();
      const { done } = await t.signIn({}, undefined, from);
      expect(done.headers.get("Location"), from).toBe("/");
    }
    expect(returnPath(undefined)).toBe("/");
    expect(returnPath("/\u0007")).toBe("/");
    expect(returnPath("/debug/g1")).toBe("/debug/g1");
    expect(returnPath(`/${"x".repeat(999)}`)).toHaveLength(1000);
  });

  it("accepts a limit the player raised above $2", async () => {
    const t = await setup();
    await t.signIn({ limit: 10 });
    expect(await t.me()).toMatchObject({ connected: true, limitRemaining: 10 });
  });

  it("signs out by clearing the cookie", async () => {
    const t = await setup();
    await t.signIn();
    const res = await t.post("/api/auth/signout", {});
    expect(res.headers.getSetCookie()).toEqual(["__Host-tq_session=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Strict"]);
    expect((await t.me()).connected).toBe(false);
  });
});

describe("session cookie", () => {
  const sessionReq = (cookie: string) => new Request(`${SITE}/api/auth/me`, { headers: { Cookie: `__Host-tq_session=${cookie}` } });

  it("rejects a tampered cookie", async () => {
    const t = await setup();
    await t.signIn();
    const good = t.browser.jar.get("__Host-tq_session")!;
    const parts = good.split(".");
    const flip = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);
    for (const i of [0, 2, 3, 4]) {
      const bad = parts.map((p, j) => (j === i ? flip(p) : p)).join(".");
      expect(await readSession(sessionReq(bad), t.auth)).toBeNull();
    }
    expect(await readSession(sessionReq("garbage"), t.auth)).toBeNull();
    expect(await readSession(sessionReq(good), t.auth)).not.toBeNull();
  });

  it("rejects the PKCE cookie used as a session", async () => {
    const t = await setup();
    await t.call("/api/auth/start");
    expect(await readSession(sessionReq(t.browser.jar.get("__Host-tq_pkce")!), t.auth)).toBeNull();
  });

  it("rejects an expired cookie, and the server clears it", async () => {
    let now = Date.now();
    const t = await setup({ now: () => now });
    await t.signIn();
    now += 25 * 3600_000;
    const res = await t.call("/api/auth/me");
    expect(await res.json()).toMatchObject({ connected: false });
    expect(res.headers.getSetCookie()[0]).toMatch(/Max-Age=0/);
  });

  it("keeps working across a secret rotation, and stops once the old secret is retired", async () => {
    const t = await setup({ sealer: await Sealer.from(OLD_SECRET) });
    await t.signIn();
    const cookie = t.browser.jar.get("__Host-tq_session")!;
    const rotating = { ...t.auth, sealer: await Sealer.from(SECRET, OLD_SECRET) };
    expect((await readSession(sessionReq(cookie), rotating))?.key).toBe(issuedKey(t.fake));
    const retired = { ...t.auth, sealer: await Sealer.from(SECRET) };
    expect(await readSession(sessionReq(cookie), retired)).toBeNull();
  });

  it("won't take a short secret", async () => {
    await expect(Sealer.from("short")).rejects.toThrow(/at least 32/);
  });
});

describe("a key that stops working", () => {
  it("comes back from /api/auth/me as key_invalid, and the cookie is cleared", async () => {
    const t = await setup();
    await t.signIn();
    t.fake.setStatus("invalid");
    const res = await t.call("/api/auth/me");
    expect(await res.json()).toEqual({ connected: false, limitRemaining: null, expiresAt: null, error: "key_invalid" });
    expect(res.headers.getSetCookie()[0]).toMatch(/^__Host-tq_session=; Max-Age=0/);
    expect(t.browser.jar.has("__Host-tq_session")).toBe(false);
  });

  it("comes back as key_out_of_credit, still connected", async () => {
    const t = await setup();
    await t.signIn();
    t.fake.setStatus("out_of_credit");
    expect(await t.me()).toEqual({ connected: true, limitRemaining: 0, expiresAt: expect.any(String), error: "key_out_of_credit" });
    expect(t.browser.jar.has("__Host-tq_session")).toBe(true);
  });
});

describe("games on the player's key", () => {
  const paid = { guesser: "anthropic/claude-opus-5.5", answerer: "openai/gpt-5.6-sol" };

  it("refuses a paid pair without a cookie", async () => {
    const t = await setup();
    const res = await t.post("/api/games", { title: "Paris", reveal: true, ...paid });
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ error: "needs_key" });
    expect(t.started).toEqual([]);
  });

  it("hands the key to the runner, outside the stored config, and leaves the free caps alone", async () => {
    const t = await setup();
    await t.signIn();
    const res = await t.post("/api/games", { title: "Paris", reveal: true, ...paid });
    expect(res.status).toBe(200);
    expect(t.started).toHaveLength(1);
    const { config, key } = t.started[0]!;
    expect(key).toBe(issuedKey(t.fake));
    expect(config).toMatchObject({ ...paid, payer: { kind: "user", owner: expect.any(String) } });
    expect(JSON.stringify(config)).not.toContain(key);
    expect(JSON.stringify(config)).not.toContain("user_1");
    expect(t.caps.status("1.2.3.4").gamesLeft).toBe(20);
  });

  it("rejects a body that isn't an object", async () => {
    const t = await setup();
    for (const body of [null, [1], "x"]) expect((await t.post("/api/games", body)).status).toBe(400);
  });

  it("ties games to a player even when OpenRouter gives no user id", async () => {
    const t = await setup();
    t.fake.next = {};
    await t.signIn({ userId: "" });
    const a = (await readSession(new Request(SITE, { headers: { Cookie: t.browser.cookie } }), t.auth))!.owner;
    expect(a).toEqual(expect.any(String));
    const u = await setup();
    await u.signIn({ userId: "" });
    expect((await readSession(new Request(SITE, { headers: { Cookie: u.browser.cookie } }), u.auth))!.owner).not.toBe(a);
  });

  it("still only takes models from the list", async () => {
    const t = await setup();
    await t.signIn();
    const res = await t.post("/api/games", { title: "Paris", guesser: "evil/model", answerer: FREE_PAIR.answerer });
    expect(res.status).toBe(400);
  });

  it("resumes a paused game with the key in the current cookie", async () => {
    const t = await setup();
    const id = "0b8a3c52-1f2e-4c8b-9a0d-2e5f6a7b8c9d";
    expect((await t.post(`/api/games/${id}/resume`, {})).status).toBe(401);
    await t.signIn();
    const res = await t.post(`/api/games/${id}/resume`, {});
    expect(res.status).toBe(200);
    expect(t.resumed).toEqual([{ id, key: issuedKey(t.fake), owner: expect.any(String) }]);
  });

  it("tells a game's page who may carry it on, without saying whose it is", async () => {
    const t = await setup();
    await t.signIn({ userId: "user_1" });
    const { id } = await (await t.post("/api/games", { title: "Paris", reveal: true, ...paid })).json();
    const view = async () => (await t.call(`/api/games/${id}`)).json();
    const payer = t.started[0]!.config.payer;
    const body = await (await t.call(`/api/games/${id}`)).text();
    expect(JSON.parse(body)).toEqual({ status: "live", resume: "yes" });
    expect(payer.kind === "user" && body.includes(payer.owner)).toBe(false);
    // No session: maybe the owner whose key expired, so they may connect.
    t.browser.jar.clear();
    expect(await view()).toEqual({ status: "live", resume: "connect" });
    // Someone else's session.
    await t.signIn({ userId: "user_2" });
    expect(await view()).toEqual({ status: "live", resume: "no" });
    expect(await (await t.call(`/api/games/${FREE_GAME}`)).json()).toEqual({ status: "live", resume: "yes" });
  });

  it("resumes a free game without a session", async () => {
    const t = await setup();
    expect((await t.post(`/api/games/${FREE_GAME}/resume`, {})).status).toBe(200);
    expect(t.resumed).toEqual([{ id: FREE_GAME, key: undefined, owner: undefined }]);
  });
});

describe("CSRF", () => {
  it("rejects state-changing requests from another origin, or with no origin", async () => {
    const t = await setup();
    await t.signIn();
    const id = "0b8a3c52-1f2e-4c8b-9a0d-2e5f6a7b8c9d";
    for (const origin of ["https://evil.example", null]) {
      for (const path of ["/api/games", "/api/auth/signout", `/api/games/${id}/resume`, "/api/classify"]) {
        const res = await t.post(path, { title: "Paris", ...FREE_PAIR }, origin);
        expect(res.status, `${path} from ${origin}`).toBe(403);
      }
    }
    expect(t.started).toEqual([]);
    expect(t.resumed).toEqual([]);
    expect(t.browser.jar.has("__Host-tq_session")).toBe(true);
  });
});

describe("without a session secret", () => {
  it("auth routes are unavailable, and free games still start", async () => {
    const started: GameConfig[] = [];
    const call = (path: string, init?: RequestInit) =>
      handleApi(new Request(`${SITE}${path}`, init), "ip", {
        caps: new Caps(),
        jev,
        fetch: wikipedia,
        games: { start: async (c) => void started.push(c), resume: async () => "ok", events: async () => new Response(""), access: async () => null, finished: async () => null },
      });
    expect((await call("/api/auth/start")).status).toBe(503);
    const res = await call("/api/games", { method: "POST", headers: { Origin: SITE }, body: JSON.stringify({ title: "Paris", ...FREE_PAIR }) });
    expect(res.status).toBe(200);
    expect(started[0]!.payer).toEqual({ kind: "free", visitor: "ip" });
  });
});

describe("OPENROUTER_CONNECT feature flag", () => {
  it("parses OPENROUTER_CONNECT strictly (only '1' or 'true' enables it)", () => {
    for (const off of [undefined, "", "0", "false", "FALSE", "yes", "on", "2"]) {
      expect(isConnectEnabled(off), String(off)).toBe(false);
    }
    for (const on of ["1", "true", "TRUE", " true ", " 1 "]) {
      expect(isConnectEnabled(on), on).toBe(true);
    }
  });

  it("disables /api/auth/*, ignores sessions, and forces free auto budgets when connectEnabled is false", async () => {
    // First obtain a real sealed session cookie while Connect is enabled.
    const enabled = await setup({ extra: { connectEnabled: true } });
    expect(await (await enabled.call("/api/free/status")).json()).toMatchObject({ connectEnabled: true });
    await enabled.signIn();
    const cookie = enabled.browser.cookie;
    expect(cookie).toContain("__Host-tq_session=");

    // Now run against a handler with connectEnabled: false (even with auth wired and a valid cookie).
    const disabled = await setup({ extra: { connectEnabled: false } });
    disabled.browser.jar.set("__Host-tq_session", enabled.browser.jar.get("__Host-tq_session")!);

    expect(await (await disabled.call("/api/free/status")).json()).toEqual({
      connectEnabled: false,
      available: true,
      gamesLeft: 20,
      humanAvailable: true,
      humanGamesLeft: 20,
    });
    expect((await disabled.call("/api/auth/start")).status).toBe(503);
    expect((await disabled.call("/api/auth/me")).status).toBe(503);
    expect((await disabled.post("/api/auth/signout", {})).status).toBe(503);

    // AI game ignores session + client-supplied paid models and starts on free auto tiers.
    const aiRes = await disabled.post("/api/games", {
      title: "Paris",
      reveal: true,
      guesser: "openai/gpt-5.6-sol",
      answerer: "anthropic/claude-opus-5.5",
    });
    expect(aiRes.status).toBe(200);
    expect(disabled.started).toHaveLength(1);
    expect(disabled.started[0]!.key).toBeUndefined();
    expect(disabled.started[0]!.config).toMatchObject({
      guesser: GUESSER_TIERS[0],
      answerer: ANSWERER_TIERS[0],
      guesserAuto: true,
      answererAuto: true,
      payer: { kind: "free", visitor: "1.2.3.4" },
    });
    expect(disabled.caps.status("1.2.3.4").gamesLeft).toBe(19);
  });
});

describe("the debug routes are decoupled from OpenRouter sign-in", () => {
  const ROUTES = ["/api/debug/games?q=x", "/api/debug/things", "/api/debug/games/abc", "/api/debug/feedback", "/api/debug/feedback?game=abc"];
  const debug = {
    findGames: async () => [],
    things: async () => [],
    game: async () => ({ game: {}, result: {}, transcript: null }) as never,
    feedback: async () => [],
  };

  it("refuses OpenRouter sessions with 403 and no owner hash when Cloudflare Access is absent", async () => {
    const t = await setup({ extra: { debug } });
    await t.signIn();
    for (const r of ROUTES) {
      const res = await t.call(r);
      expect(res.status, r).toBe(403);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.json()).toEqual({ error: "forbidden" });
    }
  });
});
