import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Sealer } from "../src/auth/seal";
import { type ChatClient, KeyError, type Message } from "../src/engine/chat";
import type { JevClient } from "../src/engine/jev";
import { FREE_PAIR, MODELS } from "../src/engine/models";
import { CATEGORIES, emptyUsage, type GameResult } from "../src/engine/types";
import { Caps } from "../src/relay/caps";
import { handleApi, type RelayDeps } from "../src/relay/handler";
import { D1Archive } from "../src/server/archive";
import type { StreamEvent } from "../src/server/events";
import { HUMAN_POOL, pickRandomTitles } from "../src/server/humanPool";
import { GameRun, type GameConfig, type RunDeps, type RunnerStore } from "../src/server/runner";
import { modelName } from "../web/src/lib/clients";
import { LocalD1 } from "./helpers";

class MemoryStore implements RunnerStore {
  data = new Map<string, unknown>();
  async get<T>(key: string) {
    return this.data.get(key) as T | undefined;
  }
  async put(key: string, value: unknown) {
    this.data.set(key, structuredClone(value));
  }
  async list<T>(prefix: string) {
    const entries = [...this.data.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b));
    return new Map(entries) as Map<string, T>;
  }
}

const PAID_MODEL = MODELS.find((m) => m.id !== FREE_PAIR.answerer)!.id;

const ARTICLES: Record<string, { extract: string; redirects?: string[] }> = {
  "Eiffel Tower": {
    extract: "The Eiffel Tower is a wrought-iron lattice tower in Paris, France.\n\n== History ==\nBuilt in 1889.",
    redirects: ["Tour Eiffel"],
  },
  "Huge Article": {
    extract: "x".repeat(410_000),
  },
};

const wikipedia = (async (url: string) => {
  const u = new URL(url);
  const title = u.searchParams.get("titles")!;
  const entry = ARTICLES[title];
  if (u.searchParams.get("prop") === "redirects") {
    return Response.json({
      query: { pages: [{ title, ns: 0, redirects: (entry?.redirects ?? []).map((t) => ({ title: t })) }] },
    });
  }
  return Response.json({
    query: {
      pages: [entry ? { title, ns: 0, revisions: [{ revid: 99 }], extract: entry.extract } : { title, missing: true }],
    },
  });
}) as unknown as typeof fetch;

function parseSse(raw: string): StreamEvent[] {
  return raw
    .split("\n\n")
    .map((chunk) => chunk.split("\n").find((l) => l.startsWith("data: ")))
    .filter((l): l is string => !!l)
    .map((l) => JSON.parse(l.slice("data: ".length)) as StreamEvent);
}

function cookiePair(setCookie: string | null): string {
  expect(setCookie).toBeTruthy();
  return setCookie!.split(";")[0]!;
}

function harness(opts: {
  chat?: ChatClient;
  jev?: JevClient;
  pickTitles?: RelayDeps["pickTitles"];
  caps?: Caps;
  sealer?: Sealer;
  rehydrateEachTurn?: boolean;
} = {}) {
  const caps = opts.caps ?? new Caps();
  const db = new LocalD1();
  const archive = new D1Archive(db, "test");
  const stores = new Map<string, MemoryStore>();
  const runs = new Map<string, GameRun>();
  const seenKeys: Array<string | undefined> = [];

  const chat: ChatClient = opts.chat ?? {
    async chat() {
      return {
        message: { role: "assistant", content: "Yes\nThe Eiffel Tower is in Paris [L1]." },
        finishReason: "stop",
        usage: { calls: 1, promptTokens: 100, completionTokens: 10, cachedTokens: 0, cost: 0.001 },
      };
    },
  };
  const jev: JevClient = opts.jev ?? {
    async decide() {
      return { answers: { same: { type: "noul", noul: 0.05 } }, usage: { calls: 1, promptTokens: 50, completionTokens: 1, cachedTokens: 0, cost: 0.0001 } };
    },
  };

  const runFor = (id: string) => {
    let store = stores.get(id);
    if (!store) {
      store = new MemoryStore();
      stores.set(id, store);
    }
    if (opts.rehydrateEachTurn) return new GameRun(store, archive);
    let run = runs.get(id);
    if (!run) {
      run = new GameRun(store, archive);
      runs.set(id, run);
    }
    return run;
  };

  const depsFor = (config: GameConfig, key?: string): RunDeps | null => {
    seenKeys.push(key);
    if (config.payer.kind === "user" && !key) return null;
    return {
      chat,
      jev,
      budget: config.payer.kind === "free" ? caps : undefined,
      callsPerSide: 45,
      notes: false,
      recap: false,
    };
  };

  const deps: RelayDeps = {
    caps,
    jev,
    fetch: wikipedia,
    auth: opts.sealer ? { sealer: opts.sealer } : undefined,
    pickTitles: opts.pickTitles ?? (() => ["Eiffel Tower"]),
    games: {
      start: async (config) => {
        await runFor(config.id).init(config);
      },
      resume: async () => "not_paused",
      events: async (id, req) => {
        const after = Number(req.headers.get("Last-Event-ID") ?? -1);
        return (await runFor(id).stream(after)) ?? new Response("not found", { status: 404 });
      },
      access: async (id, owner, playToken) => runFor(id).access(owner, playToken),
      finished: async (id) => archive.result(id),
      turn: async (id, input, key) => runFor(id).playTurn(input, (cfg) => depsFor(cfg, key)),
      giveUp: async (id, playToken) => runFor(id).giveUp(playToken),
    },
  };

  const req = (method: "GET" | "POST", path: string, body?: unknown, cookie?: string) =>
    handleApi(
      new Request(`https://example.test${path}`, {
        method,
        headers: {
          ...(method === "POST" ? { Origin: "https://example.test", "Content-Type": "application/json" } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      "1.2.3.4",
      deps,
    );

  return { req, caps, archive, runs, stores, seenKeys };
}

describe("HUMAN_POOL", () => {
  it("covers all 6 categories with 35-45+ unique titles each and picks distinct random titles", () => {
    const all = new Set<string>();
    for (const c of CATEGORIES) {
      expect(HUMAN_POOL[c].length).toBeGreaterThanOrEqual(35);
      for (const title of HUMAN_POOL[c]) {
        expect(title.trim()).toBe(title);
        expect(all.has(title)).toBe(false);
        all.add(title);
      }
      const picked = pickRandomTitles(c, 3);
      expect(picked).toHaveLength(3);
      expect(new Set(picked).size).toBe(3);
    }
  });
});

describe("You vs AI backend", () => {
  it("keeps the secret hidden while live across StartEvent, GET, SSE, and turn responses, then reveals on win", async () => {
    const seenMessages: Message[][] = [];
    const h = harness({
      rehydrateEachTurn: true,
      chat: {
        async chat(req) {
          seenMessages.push(structuredClone(req.messages));
          return {
            message: { role: "assistant", content: "Yes\nThe Eiffel Tower stands in Paris [L1]." },
            finishReason: "stop",
            usage: { calls: 1, promptTokens: 100, completionTokens: 10, cachedTokens: 0, cost: 0.001 },
          };
        },
      },
    });

    // Start human game
    const startRes = await h.req("POST", "/api/games", { mode: "human", category: "place" });
    expect(startRes.status).toBe(200);
    const setCookie = startRes.headers.get("Set-Cookie");
    const { id } = (await startRes.json()) as { id: string };
    expect(setCookie).toContain(`Path=/api/games/${id}`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Secure");
    const cookie = cookiePair(setCookie);

    // Owner sees canPlay: true without title; other viewer sees canPlay: false without title
    const ownerView = await (await h.req("GET", `/api/games/${id}`, undefined, cookie)).json();
    expect(ownerView).toEqual({ status: "live", resume: "yes", mode: "human", canPlay: true });
    expect(JSON.stringify(ownerView)).not.toContain("Eiffel");

    const otherView = await (await h.req("GET", `/api/games/${id}`)).json();
    expect(otherView).toEqual({ status: "live", resume: "yes", mode: "human", canPlay: false });
    expect(JSON.stringify(otherView)).not.toContain("Eiffel");

    // Turn 1: question -> answerer response is sanitized (no reason/commands/title)
    const t1Res = await h.req("POST", `/api/games/${id}/turn`, { kind: "question", text: "Is it in Europe?" }, cookie);
    expect(t1Res.status).toBe(200);
    const t1Raw = await t1Res.text();
    expect(t1Raw).not.toContain("Eiffel");
    expect(t1Raw).not.toContain("Paris");
    const t1 = JSON.parse(t1Raw);
    expect(t1.result).toBeUndefined();
    expect(t1.event).toMatchObject({ type: "question", turn: 1, question: "Is it in Europe?", answer: "yes", reason: "", commands: [] });

    // Turn 2: wrong guess -> answerer gets noteWrongGuess on next question (persisted across rehydration!)
    const t2Res = await h.req("POST", `/api/games/${id}/turn`, { kind: "guess", text: "Big Ben" }, cookie);
    expect(t2Res.status).toBe(200);
    const t2Raw = await t2Res.text();
    expect(t2Raw).not.toContain("Eiffel");
    expect(JSON.parse(t2Raw).event).toMatchObject({ type: "guess", turn: 2, guess: "Big Ben", correct: false });

    // Turn 3: another question -> verifies AnswererSnapshot kept turn 1 history + wrong guess note
    const t3Res = await h.req("POST", `/api/games/${id}/turn`, { kind: "question", text: "Is it in France?" }, cookie);
    expect(t3Res.status).toBe(200);
    const lastMessages = seenMessages.at(-1)!;
    expect(lastMessages.some((m) => m.role === "user" && typeof m.content === "string" && m.content.includes("Is it in Europe?"))).toBe(true);
    expect(lastMessages.some((m) => m.role === "user" && typeof m.content === "string" && m.content.includes("Big Ben"))).toBe(true);

    // Check live SSE stream before win: StartEvent and QuestionEvents contain zero secret leakage
    const liveStreamRes = await h.req("GET", `/api/games/${id}/events`);
    const reader = liveStreamRes.body!.getReader();
    const { value } = await reader.read();
    await reader.cancel();
    const liveSseText = new TextDecoder().decode(value);
    expect(liveSseText).not.toContain("Eiffel");
    expect(liveSseText).not.toContain("Paris");
    const liveEvents = parseSse(liveSseText);
    expect(liveEvents[0]).toMatchObject({ type: "start", id, category: "place", guesser: "human", mode: "human" });
    expect("title" in liveEvents[0]!).toBe(false);

    // Turn 4: winning guess (redirect match "Tour Eiffel") -> reveals title & archives
    const t4Res = await h.req("POST", `/api/games/${id}/turn`, { kind: "guess", text: "Tour Eiffel" }, cookie);
    expect(t4Res.status).toBe(200);
    const t4 = (await t4Res.json()) as { event: { correct: boolean }; result: GameResult };
    expect(t4.event.correct).toBe(true);
    expect(t4.result.outcome).toBe("won");
    expect(t4.result.turnsUsed).toBe(4);
    expect(t4.result.target.title).toBe("Eiffel Tower");

    // Finished GET returns archived result with full reason preserved
    const finalView = await (await h.req("GET", `/api/games/${id}`)).json();
    expect(finalView.status).toBe("finished");
    expect(finalView.result.target.title).toBe("Eiffel Tower");
    expect(finalView.result.events[0].reason).toContain("Eiffel Tower");
  });

  it("retries up to 3 titles when Wikipedia fails or exceeds MAX_ARTICLE_CHARS and does not hold AI concurrency slots", async () => {
    const caps = new Caps();
    const h = harness({
      caps,
      pickTitles: () => ["Missing Title", "Huge Article", "Eiffel Tower"],
    });
    const res = await h.req("POST", "/api/games", { mode: "human", category: "place" });
    expect(res.status).toBe(200);
    expect(caps.status("1.2.3.4").gamesLeft).toBe(4);
    // All 4 AI concurrency slots remain free while human plays
    for (let i = 0; i < 4; i++) {
      expect(caps.claimGame(`visitor-${i}`, `ai-${i}`)).toEqual({ ok: true });
    }
  });

  it("enforces cookie auth (403), input validation (400), concurrent turn lock (409), and 20-turn loss", async () => {
    let releaseSlow!: () => void;
    let firstSlow = true;
    const h = harness({
      chat: {
        async chat() {
          if (firstSlow) {
            firstSlow = false;
            await new Promise<void>((r) => {
              releaseSlow = r;
            });
          }
          return {
            message: { role: "assistant", content: "No\nNot that [L1]." },
            finishReason: "stop",
            usage: { calls: 1, promptTokens: 50, completionTokens: 5, cachedTokens: 0, cost: 0.0001 },
          };
        },
      },
    });
    const startRes = await h.req("POST", "/api/games", { mode: "human", category: "place" });
    const cookie = cookiePair(startRes.headers.get("Set-Cookie"));
    const { id } = (await startRes.json()) as { id: string };

    // Missing / wrong cookie -> 403
    expect((await h.req("POST", `/api/games/${id}/turn`, { kind: "question", text: "Hi?" })).status).toBe(403);
    expect((await h.req("POST", `/api/games/${id}/turn`, { kind: "question", text: "Hi?" }, "tq_human=wrong")).status).toBe(403);
    expect((await h.req("POST", `/api/games/${id}/give-up`, undefined, "tq_human=wrong")).status).toBe(403);

    // Invalid inputs -> 400
    expect((await h.req("POST", `/api/games/${id}/turn`, { kind: "other", text: "Hi?" }, cookie)).status).toBe(400);
    expect((await h.req("POST", `/api/games/${id}/turn`, { kind: "question", text: "   " }, cookie)).status).toBe(400);
    expect((await h.req("POST", `/api/games/${id}/turn`, { kind: "question", text: "a".repeat(301) }, cookie)).status).toBe(400);

    // Concurrent turn -> 409 busy
    const first = h.req("POST", `/api/games/${id}/turn`, { kind: "question", text: "Turn 1?" }, cookie);
    await new Promise((r) => setTimeout(r, 10));
    const concurrent = await h.req("POST", `/api/games/${id}/turn`, { kind: "question", text: "Turn 1b?" }, cookie);
    expect(concurrent.status).toBe(409);
    releaseSlow();
    expect((await first).status).toBe(200);

    // Play turns 2..20 -> 20th turn ends with outcome "lost" and reveals title
    let lastBody: any;
    for (let turn = 2; turn <= 20; turn++) {
      const r = await h.req("POST", `/api/games/${id}/turn`, { kind: "question", text: `Turn ${turn}?` }, cookie);
      expect(r.status).toBe(200);
      lastBody = await r.json();
    }
    expect(lastBody.result).toMatchObject({ outcome: "lost", turnsUsed: 20, target: { title: "Eiffel Tower" } });

    // Further turns after game finished -> 409
    expect((await h.req("POST", `/api/games/${id}/turn`, { kind: "question", text: "Turn 21?" }, cookie)).status).toBe(409);
  });

  it("supports give-up revealing the secret and archiving", async () => {
    const h = harness();
    const startRes = await h.req("POST", "/api/games", { mode: "human", category: "place" });
    const cookie = cookiePair(startRes.headers.get("Set-Cookie"));
    const { id } = (await startRes.json()) as { id: string };

    await h.req("POST", `/api/games/${id}/turn`, { kind: "question", text: "Is it tall?" }, cookie);
    const giveUpRes = await h.req("POST", `/api/games/${id}/give-up`, undefined, cookie);
    expect(giveUpRes.status).toBe(200);
    const { result } = (await giveUpRes.json()) as { result: GameResult };
    expect(result).toMatchObject({
      outcome: "forfeit",
      forfeitBy: "guesser",
      reason: "gave up",
      turnsUsed: 1,
      target: { title: "Eiffel Tower" },
    });
    expect(await h.archive.result(id)).toMatchObject({ outcome: "forfeit", target: { title: "Eiffel Tower" } });
  });

  it("gates paid answerer behind OpenRouter session and recovers from missing/failing key mid-game without losing progress", async () => {
    const sealer = await Sealer.from("test-secret-that-is-longer-than-32-characters!");
    const sessionToken = await sealer.seal({ k: "sk-user-key", kexp: Date.now() + 60_000, o: "owner_hash", u: 1 }, "session", Date.now() + 60_000);
    const sessionCookie = `__Host-tq_session=${sessionToken}`;

    let failKey = false;
    const h = harness({
      sealer,
      rehydrateEachTurn: true,
      chat: {
        async chat() {
          if (failKey) throw new KeyError("key_out_of_credit");
          return {
            message: { role: "assistant", content: "Yes\nTrue [L1]." },
            finishReason: "stop",
            usage: { calls: 1, promptTokens: 50, completionTokens: 5, cachedTokens: 0, cost: 0.001 },
          };
        },
      },
    });

    // Without session -> 402 needs_key for paid answerer
    const blocked = await h.req("POST", "/api/games", { mode: "human", category: "place", answerer: PAID_MODEL });
    expect(blocked.status).toBe(402);

    // With session -> starts paid human game
    const started = await h.req("POST", "/api/games", { mode: "human", category: "place", answerer: PAID_MODEL }, sessionCookie);
    expect(started.status).toBe(200);
    const playCookie = cookiePair(started.headers.get("Set-Cookie"));
    const { id } = (await started.json()) as { id: string };

    // Missing session cookie on turn -> 401 needs_key, game stays alive
    const noSession = await h.req("POST", `/api/games/${id}/turn`, { kind: "question", text: "Is it old?" }, playCookie);
    expect(noSession.status).toBe(401);
    expect(await noSession.json()).toMatchObject({ error: "needs_key" });

    // Out-of-credit key -> 402 key_out_of_credit, game stays alive
    failKey = true;
    const broke = await h.req("POST", `/api/games/${id}/turn`, { kind: "question", text: "Is it old?" }, `${playCookie}; ${sessionCookie}`);
    expect(broke.status).toBe(402);
    expect(await broke.json()).toMatchObject({ error: "key_out_of_credit" });

    // Reconnected / working key -> turn 1 succeeds cleanly without losing the game
    failKey = false;
    const ok = await h.req("POST", `/api/games/${id}/turn`, { kind: "question", text: "Is it old?" }, `${playCookie}; ${sessionCookie}`);
    expect(ok.status).toBe(200);
    expect((await ok.json()).event).toMatchObject({ turn: 1, answer: "yes" });
  });
});

describe("You vs AI client invariants", () => {
  it('renders modelName("human") as "You"', () => {
    expect(modelName("human")).toBe("You");
  });

  it("uses zero localStorage or sessionStorage in web/src/", () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
        d.isDirectory() ? walk(join(dir, d.name)) : /\.(ts|tsx)$/.test(d.name) ? [join(dir, d.name)] : [],
      );
    for (const file of walk("web/src")) {
      const src = readFileSync(file, "utf8");
      expect(src, file).not.toMatch(/\blocalStorage\b|\bsessionStorage\b/);
    }
  });
});
