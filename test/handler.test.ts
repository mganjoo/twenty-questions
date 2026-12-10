import { describe, expect, it } from "vitest";
import { handleApi, type CapsApi, type DebugApi, type GamesApi, type RelayDeps } from "../src/relay/handler";
import { Caps, type CapsKV, SplitCaps } from "../src/relay/caps";
import { D1Archive } from "../src/server/archive";
import { type GameConfig, GameRun, HUMAN_MAX_MS } from "../src/server/runner";
import type { JevClient } from "../src/engine/jev";
import { emptyUsage } from "../src/engine/types";
import { LocalD1, MemoryStore } from "./helpers";

const games: GamesApi = {
  start: async () => {},
  resume: async () => "not_paused",
  events: async () => new Response(null, { status: 404 }),
  access: async () => null,
  finished: async () => null,
};

const jev: JevClient = {
  async decide() {
    return { answers: { category: { type: "choice" as const, choice: "place", confidence: 0.9, probabilities: {} } }, usage: emptyUsage() };
  },
};

function setup(caps: CapsApi = new Caps(), extra: Partial<RelayDeps> = {}) {
  return (path: string, body?: unknown) =>
    handleApi(new Request(`https://x${path}`, body === undefined ? { method: "GET" } : { method: "POST", headers: { Origin: "https://x" }, body: JSON.stringify(body) }), "1.2.3.4", { caps, games, jev, ...extra });
}

describe("handleApi", () => {
  it("reports free games left for AI and human modes across tier rollover", async () => {
    const caps = new Caps();
    const call = setup(caps);
    expect(await (await call("/api/free/status")).json()).toEqual({
      available: true,
      gamesLeft: 20,
      humanAvailable: true,
      humanGamesLeft: 20,
    });

    // Exhausting Hydrogen ($2) and Haiku ($3) leaves Opus ($2) serving both guesser and answerer.
    caps.addCost(2, "google/gemini-4-hydrogen");
    caps.addCost(3, "anthropic/claude-haiku-5.5");
    expect(await (await call("/api/free/status")).json()).toEqual({
      available: true,
      gamesLeft: 20,
      humanAvailable: true,
      humanGamesLeft: 20,
    });

    // Exhausting Opus ($2) as well leaves no tier -> closes both AI and Me modes.
    caps.addCost(2, "anthropic/claude-opus-5.5");
    expect(await (await call("/api/free/status")).json()).toEqual({
      available: false,
      gamesLeft: 0,
      humanAvailable: false,
      humanGamesLeft: 0,
    });
  });

  it("classifies through Jev", async () => {
    const call = setup();
    expect(await (await call("/api/classify", { title: "Paris", summary: "City" })).json()).toMatchObject({ category: "place" });
  });

  it("no longer serves removed browser-side or OpenRouter OAuth routes", async () => {
    const call = setup();
    for (const path of ["/api/free/start", "/api/free/chat/completions", "/api/validate", "/api/judge", "/api/auth/signout"]) {
      expect((await call(path, {})).status, path).toBe(404);
    }
    expect((await call("/api/auth/start")).status).toBe(405);
    expect((await call("/api/auth/me")).status).toBe(405);
  });

  it("rejects malformed or non-object bodies, cross-origin POSTs, and unknown routes", async () => {
    const call = setup();
    const bad = await handleApi(new Request("https://x/api/classify", { method: "POST", headers: { Origin: "https://x" }, body: "{nope" }), "v", { caps: new Caps(), games, jev });
    expect(bad.status).toBe(400);
    for (const body of [null, [1], "x"]) {
      expect((await call("/api/games", body)).status).toBe(400);
    }
    expect((await call("/api/whatever", {})).status).toBe(404);

    // CSRF: state-changing requests must come from the same origin.
    const id = "0b8a3c52-1f2e-4c8b-9a0d-2e5f6a7b8c9d";
    for (const origin of ["https://evil.example", null]) {
      for (const path of ["/api/games", `/api/games/${id}/resume`, "/api/classify", "/api/feedback"]) {
        const headers = new Headers();
        if (origin) headers.set("Origin", origin);
        const res = await handleApi(new Request(`https://x${path}`, { method: "POST", headers, body: "{}" }), "1.2.3.4", { caps: new Caps(), games, jev });
        expect(res.status, `${path} from ${origin}`).toBe(403);
      }
    }
  });

  it("resumes a paused game without a session", async () => {
    const id = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
    const resumed: string[] = [];
    const call = setup(new Caps(), {
      games: {
        ...games,
        resume: async (gid) => (resumed.push(gid), "ok"),
      },
    });
    expect((await call(`/api/games/${id}/resume`, {})).status).toBe(200);
    expect(resumed).toEqual([id]);
  });

  it("never persists raw IPv4 or IPv6 strings in CapsKV or GameRunner RunnerStore for free AI and human games", async () => {
    const kvData = new Map<string, unknown>();
    const kv: CapsKV = {
      get: async <T>(k: string) => kvData.get(k) as T | undefined,
      put: async (k, v) => void kvData.set(k, structuredClone(v)),
      deleteAll: async () => void kvData.clear(),
    };
    const caps = new SplitCaps(kv, undefined, () => Date.UTC(2026, 10, 27, 12));
    const stores = new Map<string, MemoryStore>();
    const wiki = (async (url: string) => {
      const u = new URL(url);
      if (u.searchParams.get("prop") === "redirects") return Response.json({ query: { pages: [{ title: "Paris", ns: 0 }] } });
      return Response.json({ query: { pages: [{ title: "Paris", ns: 0, revisions: [{ revid: 7 }], extract: "Paris is the capital of France." }] } });
    }) as unknown as typeof fetch;

    const runnerGames: GamesApi = {
      ...games,
      start: async (cfg: GameConfig) => {
        const store = new MemoryStore();
        stores.set(cfg.id, store);
        await new GameRun(store).init(cfg);
      },
    };
    const post = (ip: string, body: unknown) =>
      handleApi(new Request("https://x/api/games", { method: "POST", headers: { Origin: "https://x" }, body: JSON.stringify(body) }), ip, {
        caps,
        games: runnerGames,
        jev,
        fetch: wiki,
        pickTargets: () => [{ title: "Paris", category: "place", themes: ["capital of France"] }],
      });

    const ipv4 = "198.51.100.42";
    const ipv6 = "2001:db8:abcd:ef01::42";
    const aiRes = await post(ipv4, { title: "Paris", reveal: true });
    expect(aiRes.status).toBe(200);
    const { id: aiId } = await aiRes.json();

    const humanRes = await post(ipv6, { mode: "human", category: "place" });
    expect(humanRes.status).toBe(200);
    const { id: humanId } = await humanRes.json();

    for (const id of [aiId, humanId]) {
      const store = stores.get(id)!;
      const runnerDump = JSON.stringify([...store.data.entries()]);
      for (const forbidden of [ipv4, ipv6, "2001:db8:abcd", '"visitor"', '"payer"']) {
        expect(runnerDump).not.toContain(forbidden);
      }
    }

    const capsDump = JSON.stringify([...kvData.entries()]);
    for (const forbidden of [ipv4, ipv6, "2001:db8:abcd"]) {
      expect(capsDump).not.toContain(forbidden);
    }
    const visitorKeys = [...kvData.keys()].filter((k) => k.startsWith("v:"));
    expect(visitorKeys).toHaveLength(2);
    for (const k of visitorKeys) expect(k).toMatch(/^v:[0-9a-f]{32}$/);
  });
});

describe("Caps snapshot", () => {
  it("survives a round trip, as the Durable Object stores it", () => {
    const now = () => Date.UTC(2026, 10, 27);
    const a = new Caps(undefined, now);
    a.claimGame("ip");
    a.addCost(0.4, "google/gemini-4-hydrogen");
    const b = new Caps(undefined, now).restore(JSON.parse(JSON.stringify(a.snapshot())));
    expect(b.status("ip")).toEqual({ available: true, gamesLeft: 19, humanAvailable: true, humanGamesLeft: 19 });
    b.addCost(1.7, "google/gemini-4-hydrogen");
    b.addCost(2.0, "anthropic/claude-opus-5.5");
    b.addCost(3.0, "anthropic/claude-haiku-5.5");
    expect(b.status("other").available).toBe(false);
    expect(b.status("other").humanAvailable).toBe(false);
  });
});

describe("live debug endpoints (/api/debug/live and /api/debug/games/<id> DO fallback)", () => {
  const allowAccess = { verify: async () => true };

  it("falls back to GameRunner DO for live games, prefers D1 once archived, and tracks /api/debug/live including expired human games", async () => {
    let now = Date.UTC(2026, 11, 5, 11, 0, 0);
    const caps = new Caps(undefined, () => now);
    const archive = new D1Archive(new LocalD1(), "v-live");
    const runs = new Map<string, GameRun>();
    const snapshotCalls: string[] = [];

    const wiki = (async (url: string) => {
      const u = new URL(url);
      if (u.searchParams.get("prop") === "redirects") return Response.json({ query: { pages: [{ title: "Paris", ns: 0 }] } });
      return Response.json({ query: { pages: [{ title: "Paris", ns: 0, revisions: [{ revid: 7 }], extract: "Paris is the capital of France." }] } });
    }) as unknown as typeof fetch;

    const liveGamesApi: GamesApi = {
      ...games,
      start: async (cfg) => {
        const run = new GameRun(new MemoryStore(), archive, "v-live");
        runs.set(cfg.id, run);
        await run.init(cfg, () => now);
      },
      access: async (id, token) => (await runs.get(id)?.access(token)) ?? null,
      finished: (id) => archive.result(id),
      debugSnapshot: async (id) => {
        snapshotCalls.push(id);
        return (await runs.get(id)?.debugSnapshot(() => now)) ?? null;
      },
    };

    const call = (path: string, body?: unknown, debugAccess = allowAccess) =>
      handleApi(
        new Request(`https://x${path}`, body === undefined ? { method: "GET" } : { method: "POST", headers: { Origin: "https://x" }, body: JSON.stringify(body) }),
        "1.2.3.4",
        {
          caps,
          games: liveGamesApi,
          jev,
          debug: archive,
          debugAccess,
          fetch: wiki,
          pickTargets: () => [{ title: "Paris", category: "place", themes: ["capital of France"] }],
        },
      );

    // Start an AI game and a human game via POST /api/games.
    const aiRes = await call("/api/games", { title: "Paris", reveal: true });
    expect(aiRes.status).toBe(200);
    const { id: aiId } = await aiRes.json();

    now += 1000;
    const humanRes = await call("/api/games", { mode: "human", category: "place" });
    expect(humanRes.status).toBe(200);
    const { id: humanId } = await humanRes.json();

    // Public GET /api/games/<id> still hides secret and returns live metadata only.
    const pubHuman = await call(`/api/games/${humanId}`);
    expect(pubHuman.status).toBe(200);
    expect(await pubHuman.json()).toEqual({ status: "live", mode: "human", canPlay: false });

    // /api/debug/games/<id> falls back to DO when not in D1, and returns 404 when neither has it.
    const liveAiDebug = await call(`/api/debug/games/${aiId}`);
    expect(liveAiDebug.status).toBe(200);
    expect(await liveAiDebug.json()).toMatchObject({
      live: true,
      status: "pending",
      game: { id: aiId, target_title: "Paris", outcome: null, finished_at: null },
    });

    const liveHumanDebug = await call(`/api/debug/games/${humanId}`);
    expect(liveHumanDebug.status).toBe(200);
    expect(await liveHumanDebug.json()).toMatchObject({
      live: true,
      status: "human",
      game: { id: humanId, target_title: "Paris", guesser: "human", outcome: null },
    });

    const missingDebug = await call("/api/debug/games/00000000-0000-4000-8000-000000000000");
    expect(missingDebug.status).toBe(404);

    // /api/debug/live lists both recent starts newest-first with their live DO statuses.
    const liveListRes = await call("/api/debug/live");
    expect(liveListRes.status).toBe(200);
    expect(liveListRes.headers.get("Cache-Control")).toBe("no-store");
    expect(await liveListRes.json()).toMatchObject({
      games: [
        { id: humanId, mode: "human", status: "human", title: "Paris", turns_used: 0 },
        { id: aiId, mode: "ai", status: "pending", title: "Paris", turns_used: 0 },
      ],
    });

    // Expire and archive the human game at the 24h limit (0097): /api/debug/live marks it "archived" without waking its DO,
    // and /api/debug/games/<id> serves the D1 archived copy (live: undefined) instead of DO.
    now += HUMAN_MAX_MS + 1000;
    expect(await runs.get(humanId)!.expireHuman(() => now)).toEqual({ handled: true });

    snapshotCalls.length = 0;
    const afterExpireRes = await call("/api/debug/live");
    expect(afterExpireRes.status).toBe(200);
    const afterExpire = await afterExpireRes.json();
    expect(afterExpire.games).toMatchObject([
      { id: humanId, status: "archived", outcome: "forfeit", title: "Paris" },
      { id: aiId, status: "pending", title: "Paris" },
    ]);
    // Archived human game did not trigger a DO debugSnapshot call.
    expect(snapshotCalls).toEqual([aiId]);

    snapshotCalls.length = 0;
    const archivedHumanDebug = await call(`/api/debug/games/${humanId}`);
    expect(archivedHumanDebug.status).toBe(200);
    const archivedBody = await archivedHumanDebug.json();
    expect(archivedBody.live).toBeUndefined();
    expect(archivedBody.game).toMatchObject({ id: humanId, outcome: "forfeit" });
    expect(snapshotCalls).toEqual([]);

    // Unauthenticated requests to both routes fail closed with 403.
    const noAuthLive = await handleApi(new Request("https://x/api/debug/live"), "1.2.3.4", {
      caps,
      games: liveGamesApi,
      jev,
      debug: archive,
    });
    expect(noAuthLive.status).toBe(403);
    const noAuthGame = await handleApi(new Request(`https://x/api/debug/games/${aiId}`), "1.2.3.4", {
      caps,
      games: liveGamesApi,
      jev,
      debug: archive,
    });
    expect(noAuthGame.status).toBe(403);
  });

  it("marks recent games whose DO has no state as missing without failing /api/debug/live", async () => {
    const caps = new Caps();
    caps.claimGame("1.2.3.4", "ghost-1", {
      recent: { mode: "ai", category: "place", guesser: "g", answerer: "a" },
    });
    const debug: DebugApi = {
      findGames: async () => [],
      things: async () => [],
      game: async () => null,
      feedback: async () => [],
    };
    const res = await handleApi(new Request("https://x/api/debug/live"), "1.2.3.4", {
      caps,
      games: { ...games, debugSnapshot: async () => null },
      jev,
      debug,
      debugAccess: allowAccess,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      games: [{ id: "ghost-1", status: "missing" }],
    });
  });
});
