import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ChatClient, type Message } from "../src/engine/chat";
import type { JevClient } from "../src/engine/jev";
import { ANSWERER_TIERS, AUTO_ANSWERER } from "../src/engine/models";
import { CATEGORIES, type GameResult } from "../src/engine/types";
import { Caps } from "../src/relay/caps";
import { handleApi, type RelayDeps } from "../src/relay/handler";
import { D1Archive } from "../src/server/archive";
import type { StreamEvent } from "../src/server/events";
import { HUMAN_POOL, pickRandomTargets, pickRandomTitles, type HumanTarget } from "../src/server/humanPool";
import { GameRun, HUMAN_MAX_MS, type GameConfig, type RunDeps, type RunnerStore } from "../src/server/runner";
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

const EIFFEL_TARGET: HumanTarget = {
  title: "Eiffel Tower",
  themes: ["wrought-iron lattice tower", "Paris, France / 1889 World's Fair"],
};

const ALEX_TARGET: HumanTarget = {
  title: "Alexander the Great",
  themes: ["ancient Greece / Macedon", "king / military conqueror"],
};

const PARIS_TARGET: HumanTarget = {
  title: "Paris",
  themes: ["capital of France", "Seine River / Eiffel Tower"],
};

const TIGER_TARGET: HumanTarget = {
  title: "Tiger",
  themes: ["largest big cat", "orange coat with black stripes"],
};

const PENGUIN_TARGET: HumanTarget = {
  title: "Penguin",
  themes: ["flightless aquatic bird", "Southern Hemisphere / tuxedo plumage"],
};

const ARTICLES: Record<string, { extract: string; redirects?: string[] }> = {
  "Eiffel Tower": {
    extract: "The Eiffel Tower is a wrought-iron lattice tower in Paris, France.\n\n== History ==\nBuilt in 1889.",
    redirects: ["Tour Eiffel"],
  },
  "Alexander the Great": {
    extract: "Alexander III of Macedon, commonly known as Alexander the Great, was a king of the ancient Greek kingdom of Macedon.\n\n== Life ==\nHe died at age 32.",
    redirects: ["Alexander III of Macedon"],
  },
  Paris: {
    extract: "Paris is the capital and largest city of France.\n\n== Geography ==\nLocated on the Seine.",
    redirects: ["City of Light"],
  },
  Tiger: {
    extract: "The tiger is a large cat and a member of the genus Panthera native to Asia.",
  },
  Penguin: {
    extract: "Penguins are a group of aquatic flightless birds from the Southern Hemisphere.",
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
  pickTargets?: RelayDeps["pickTargets"];
  caps?: Caps;
  rehydrateEachTurn?: boolean;
} = {}) {
  const caps = opts.caps ?? new Caps();
  const db = new LocalD1();
  const archive = new D1Archive(db, "test");
  const stores = new Map<string, MemoryStore>();
  const runs = new Map<string, GameRun>();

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
    async decide(state) {
      const raw = String((state as { player_input?: string }).player_input ?? "");
      const isGuess = !raw.endsWith("?") && !/^(?:is|was|did|does|do|has|have|can)\b/i.test(raw);
      return {
        answers: {
          is_guess: { type: "noul", noul: isGuess ? 0.95 : 0.05 },
          same: { type: "noul", noul: 0.05 },
        },
        usage: { calls: 1, promptTokens: 50, completionTokens: 1, cachedTokens: 0, cost: 0.0001 },
      };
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

  const depsFor = (): RunDeps => ({
    chat,
    jev,
    budget: caps,
    callsPerSide: 45,
    recap: false,
  });

  const deps: RelayDeps = {
    caps,
    jev,
    fetch: wikipedia,
    pickTargets: opts.pickTargets ?? (() => [EIFFEL_TARGET]),
    feedback: {
      source: async (id) => (await runFor(id).reportSource()) ?? (await archive.reportSource(id)),
      add: (r) => archive.addFeedback(r),
    },
    games: {
      start: async (config: GameConfig) => {
        await runFor(config.id).init(config);
      },
      resume: async () => "not_paused",
      events: async (id, req) => {
        const after = Number(req.headers.get("Last-Event-ID") ?? -1);
        return (await runFor(id).stream(after)) ?? new Response("not found", { status: 404 });
      },
      access: async (id, playToken) => runFor(id).access(playToken),
      finished: async (id) => archive.result(id),
      turn: async (id, input) => runFor(id).playTurn(input, depsFor),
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

  return { req, caps, archive, runs, stores };
}

describe("HUMAN_POOL", () => {
  it("covers all 6 categories with 35+ unique entries, each with 2-3 judicious non-empty themes", () => {
    const all = new Set<string>();
    for (const c of CATEGORIES) {
      expect(HUMAN_POOL[c].length).toBeGreaterThanOrEqual(35);
      for (const entry of HUMAN_POOL[c]) {
        expect(entry.title.trim()).toBe(entry.title);
        expect(all.has(entry.title)).toBe(false);
        all.add(entry.title);

        // 2-3 judicious, non-empty, distinct distinguishing themes (no saturation)
        expect(entry.themes.length, entry.title).toBeGreaterThanOrEqual(2);
        expect(entry.themes.length, entry.title).toBeLessThanOrEqual(3);
        const seenThemes = new Set<string>();
        for (const theme of entry.themes) {
          expect(theme.trim(), `${entry.title}: ${theme}`).toBe(theme);
          expect(theme.length, entry.title).toBeGreaterThan(2);
          expect(seenThemes.has(theme.toLowerCase()), `${entry.title} dup theme`).toBe(false);
          seenThemes.add(theme.toLowerCase());
        }
      }
      const picked = pickRandomTargets(c, 3);
      expect(picked).toHaveLength(3);
      expect(new Set(picked.map((p) => p.title)).size).toBe(3);
      expect(pickRandomTitles(c, 3)).toHaveLength(3);
    }
  });

  it("avoids breeds, over-specific subspecies traps, ambiguous franchise titles, and disambig traps", () => {
    const titles = new Set(CATEGORIES.flatMap((c) => HUMAN_POOL[c].map((t) => t.title)));
    const forbidden = [
      "Golden retriever",
      "African elephant",
      "Emperor penguin",
      "Bottlenose dolphin",
      "Honey bee",
      "Monarch butterfly",
      "Harry Potter and the Philosopher's Stone",
      "Brownie",
      "Pufferfish",
      "Peacock",
      "Peter Pan",
      "Cobra",
    ];
    for (const bad of forbidden) expect(titles.has(bad), `unexpected trap: ${bad}`).toBe(false);

    const expectedNatural = ["Elephant", "Penguin", "Dolphin", "Bee", "Butterfly", "Alexander the Great", "Chocolate brownie", "Peter Pan (character)"];
    for (const good of expectedNatural) expect(titles.has(good), `missing natural title: ${good}`).toBe(true);
  });
});

describe("You vs AI backend", () => {
  it("keeps secret and themes hidden while live across StartEvent, GET, SSE, and turn responses, then reveals title on win", async () => {
    const seenMessages: Message[][] = [];
    const h = harness({
      rehydrateEachTurn: true,
      chat: {
        async chat(req) {
          seenMessages.push(structuredClone(req.messages));
          const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
          const isBigBen = typeof lastUser?.content === "string" && lastUser.content.includes("Big Ben");
          return {
            message: {
              role: "assistant",
              content: isBigBen ? "No\nThe Eiffel Tower is in Paris, not London [L1]." : "Yes\nThe Eiffel Tower stands in Paris [L1].",
            },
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

    // Owner sees canPlay: true without title or themes; other viewer sees canPlay: false without title or themes
    const ownerView = await (await h.req("GET", `/api/games/${id}`, undefined, cookie)).json();
    expect(ownerView).toEqual({ status: "live", mode: "human", canPlay: true });
    expect(JSON.stringify(ownerView)).not.toContain("Eiffel");
    expect(JSON.stringify(ownerView)).not.toContain("wrought-iron");

    const otherView = await (await h.req("GET", `/api/games/${id}`)).json();
    expect(otherView).toEqual({ status: "live", mode: "human", canPlay: false });
    expect(JSON.stringify(otherView)).not.toContain("Eiffel");
    expect(JSON.stringify(otherView)).not.toContain("wrought-iron");

    // Turn 1: question -> routed to Answerer, sanitized (no reason/commands/title/themes)
    const t1Res = await h.req("POST", `/api/games/${id}/turn`, { text: "Is it in Europe?" }, cookie);
    expect(t1Res.status).toBe(200);
    const t1Raw = await t1Res.text();
    expect(t1Raw).not.toContain("Eiffel");
    expect(t1Raw).not.toContain("Paris");
    expect(t1Raw).not.toContain("wrought-iron");
    const t1 = JSON.parse(t1Raw);
    expect(t1.result).toBeUndefined();
    expect(t1.event).toMatchObject({ type: "question", turn: 1, question: "Is it in Europe?", answer: "yes", reason: "", commands: [] });

    // Turn 2: non-winning guess-like input -> routes to Answerer (never emits wrong GuessEvent), sanitized live
    const answerCallsBeforeBigBen = seenMessages.length;
    const t2Res = await h.req("POST", `/api/games/${id}/turn`, { text: "Big Ben" }, cookie);
    expect(t2Res.status).toBe(200);
    expect(seenMessages.length).toBe(answerCallsBeforeBigBen + 1);
    const t2Raw = await t2Res.text();
    expect(t2Raw).not.toContain("Eiffel");
    expect(t2Raw).not.toContain("wrought-iron");
    expect(JSON.parse(t2Raw).event).toMatchObject({ type: "question", turn: 2, question: "Big Ben", answer: "no", reason: "", commands: [] });

    // Turn 3: another question -> verifies AnswererSnapshot kept turn 1 & turn 2 history across rehydration
    const t3Res = await h.req("POST", `/api/games/${id}/turn`, { text: "Is it in France?" }, cookie);
    expect(t3Res.status).toBe(200);
    const lastMessages = seenMessages.at(-1)!;
    expect(lastMessages.some((m) => m.role === "user" && typeof m.content === "string" && m.content.includes("Is it in Europe?"))).toBe(true);
    expect(lastMessages.some((m) => m.role === "user" && typeof m.content === "string" && m.content.includes("Big Ben"))).toBe(true);

    // Check live SSE stream before win: StartEvent and QuestionEvents contain zero secret/theme leakage
    const liveStreamRes = await h.req("GET", `/api/games/${id}/events`);
    const reader = liveStreamRes.body!.getReader();
    const { value } = await reader.read();
    await reader.cancel();
    const liveSseText = new TextDecoder().decode(value);
    expect(liveSseText).not.toContain("Eiffel");
    expect(liveSseText).not.toContain("Paris");
    expect(liveSseText).not.toContain("wrought-iron");
    expect(liveSseText).not.toContain("themes");
    expect(liveSseText).not.toContain("hydrogen");
    expect(liveSseText).not.toContain("haiku");
    const liveEvents = parseSse(liveSseText);
    expect(liveEvents[0]).toMatchObject({ type: "start", id, category: "place", guesser: "human", answerer: AUTO_ANSWERER, mode: "human" });
    expect("title" in liveEvents[0]!).toBe(false);
    expect("themes" in liveEvents[0]!).toBe(false);

    // Turn 4: winning guess (redirect match wrapped in "Is it ...?") -> fast-path win with exact verbatim input, reveals title & archives
    const answerCallsBeforeWin = seenMessages.length;
    const t4Res = await h.req("POST", `/api/games/${id}/turn`, { text: "Is it the Tour Eiffel?" }, cookie);
    expect(t4Res.status).toBe(200);
    expect(seenMessages.length).toBe(answerCallsBeforeWin);
    const t4 = (await t4Res.json()) as { event: { guess: string; correct: boolean; method: string }; result: GameResult };
    expect(t4.event).toMatchObject({ guess: "Is it the Tour Eiffel?", correct: true, method: "alias" });
    expect(t4.result.outcome).toBe("won");
    expect(t4.result.turnsUsed).toBe(4);
    expect(t4.result.target.title).toBe("Eiffel Tower");
    expect(t4.result.answerer).toBe(ANSWERER_TIERS[0]);
    expect(t4.result.answererAuto).toBe(true);

    // Finished GET returns archived result with full reason preserved, real answerer + answererAuto: true
    const finalView = await (await h.req("GET", `/api/games/${id}`)).json();
    expect(finalView.status).toBe("finished");
    expect(finalView.result.target.title).toBe("Eiffel Tower");
    expect(finalView.result.answerer).toBe(ANSWERER_TIERS[0]);
    expect(finalView.result.answererAuto).toBe(true);
    expect(finalView.result.events[0].reason).toContain("Eiffel Tower");
  });

  it("routes single-box turns via Jev (is_guess=false && same>=0.8 never wins; Turn 1 vs Turn 13 history + themes context)", async () => {
    const jevStates: any[] = [];
    let answererCalls = 0;

    // 1. Relational question when target IS Paris: Jev returns is_guess=false & same=0.95 -> MUST route to Answerer, NOT win.
    const parisHarness = harness({
      pickTargets: () => [PARIS_TARGET],
      chat: {
        async chat() {
          answererCalls++;
          return {
            message: { role: "assistant", content: "Yes\nParis is in Paris [L1]." },
            finishReason: "stop",
            usage: { calls: 1, promptTokens: 50, completionTokens: 5, cachedTokens: 0, cost: 0.0001 },
          };
        },
      },
      jev: {
        async decide(state) {
          jevStates.push(structuredClone(state));
          return {
            answers: {
              is_guess: { type: "noul", noul: 0.05 },
              same: { type: "noul", noul: 0.95 },
            },
            usage: { calls: 1, promptTokens: 50, completionTokens: 1, cachedTokens: 0, cost: 0.0001 },
          };
        },
      },
    });
    const pStart = await parisHarness.req("POST", "/api/games", { mode: "human", category: "place" });
    const pCookie = cookiePair(pStart.headers.get("Set-Cookie"));
    const { id: pId } = (await pStart.json()) as { id: string };
    const pTurn = await (await parisHarness.req("POST", `/api/games/${pId}/turn`, { text: "Is it in Paris?" }, pCookie)).json();
    expect(pTurn.event).toMatchObject({ type: "question", turn: 1, question: "Is it in Paris?", answer: "yes" });
    expect(pTurn.result).toBeUndefined();
    expect(answererCalls).toBe(1);

    // 2. Alexander the Great: Turn 1 "Alexander" gets empty history -> rejected; Turn 13 "Alexander" gets full 12-turn history + themes -> wins & skips Answerer!
    const alexStates: any[] = [];
    let alexAnswerCalls = 0;
    const alexHarness = harness({
      rehydrateEachTurn: true,
      pickTargets: () => [ALEX_TARGET],
      chat: {
        async chat() {
          alexAnswerCalls++;
          return {
            message: { role: "assistant", content: "Yes\nAlexander III of Macedon was an ancient Greek king [L1]." },
            finishReason: "stop",
            usage: { calls: 1, promptTokens: 50, completionTokens: 5, cachedTokens: 0, cost: 0.0001 },
          };
        },
      },
      jev: {
        async decide(state: any) {
          alexStates.push(structuredClone(state));
          const isGuess = state.candidate_guess === "Alexander";
          // Only accept shorthand "Alexander" once history has >= 10 turns
          const same = isGuess && state.history.length >= 10 ? 0.92 : 0.35;
          return {
            answers: {
              is_guess: { type: "noul", noul: isGuess ? 0.96 : 0.04 },
              same: { type: "noul", noul: same },
            },
            usage: { calls: 1, promptTokens: 50, completionTokens: 1, cachedTokens: 0, cost: 0.0001 },
          };
        },
      },
    });
    const aStart = await alexHarness.req("POST", "/api/games", { mode: "human", category: "person" });
    const aCookie = cookiePair(aStart.headers.get("Set-Cookie"));
    const { id: aId } = (await aStart.json()) as { id: string };

    // Turn 1: premature "Alexander" -> empty history, not a win -> routes to Answerer as a normal QuestionEvent
    const t1 = await (await alexHarness.req("POST", `/api/games/${aId}/turn`, { text: "Alexander" }, aCookie)).json();
    expect(t1.event).toMatchObject({ type: "question", turn: 1, question: "Alexander", answer: "yes" });
    expect(alexAnswerCalls).toBe(1);
    expect(alexStates[0]).toMatchObject({
      category: "person",
      target: "Alexander the Great",
      themes: ["ancient Greece / Macedon", "king / military conqueror"],
      history: [],
    });

    // Turns 2..12: 11 questions establishing ancient Greece / military conqueror
    for (let turn = 2; turn <= 12; turn++) {
      const r = await (await alexHarness.req("POST", `/api/games/${aId}/turn`, { text: `Question ${turn}?` }, aCookie)).json();
      expect(r.event.type).toBe("question");
    }
    expect(alexAnswerCalls).toBe(12);

    // Turn 13: "Is it Alexander?" -> sends full 12-turn history + themes + category, wins verbatim, skips Answerer
    const t13 = await (await alexHarness.req("POST", `/api/games/${aId}/turn`, { text: "Is it Alexander?" }, aCookie)).json();
    expect(alexAnswerCalls).toBe(12);
    expect(t13.event).toMatchObject({ type: "guess", turn: 13, guess: "Is it Alexander?", correct: true, method: "jev" });
    expect(t13.result).toMatchObject({ outcome: "won", turnsUsed: 13, target: { title: "Alexander the Great" } });
    const t13State = alexStates.at(-1)!;
    expect(t13State.category).toBe("person");
    expect(t13State.themes).toEqual(["ancient Greece / Macedon", "king / military conqueror"]);
    expect(t13State.history).toHaveLength(12);
    expect(t13State.history[0]).toEqual({ turn: 1, question: "Alexander", answer: "Yes" });
    expect(t13State.history[1]).toEqual({ turn: 2, question: "Question 2?", answer: "Yes" });

    // 3. Bare-word "Cat" against Tiger -> Yes (QuestionEvent), against Penguin -> No (QuestionEvent), never wrong GuessEvent
    const alwaysGuessWrongJev: JevClient = {
      async decide() {
        return {
          answers: { is_guess: { type: "noul", noul: 0.95 }, same: { type: "noul", noul: 0.05 } },
          usage: { calls: 1, promptTokens: 50, completionTokens: 1, cachedTokens: 0, cost: 0.0001 },
        };
      },
    };
    const tigerHarness = harness({
      pickTargets: () => [TIGER_TARGET],
      jev: alwaysGuessWrongJev,
      chat: {
        async chat() {
          return {
            message: { role: "assistant", content: "Yes\nA tiger is a large cat [L1]." },
            finishReason: "stop",
            usage: { calls: 1, promptTokens: 50, completionTokens: 5, cachedTokens: 0, cost: 0.0001 },
          };
        },
      },
    });
    const tgStart = await tigerHarness.req("POST", "/api/games", { mode: "human", category: "animal" });
    const tgCookie = cookiePair(tgStart.headers.get("Set-Cookie"));
    const { id: tgId } = (await tgStart.json()) as { id: string };
    const tgTurn = await (await tigerHarness.req("POST", `/api/games/${tgId}/turn`, { text: "Cat" }, tgCookie)).json();
    expect(tgTurn.event).toMatchObject({ type: "question", turn: 1, question: "Cat", answer: "yes" });
    expect(tgTurn.result).toBeUndefined();

    const penguinHarness = harness({
      pickTargets: () => [PENGUIN_TARGET],
      jev: alwaysGuessWrongJev,
      chat: {
        async chat() {
          return {
            message: { role: "assistant", content: "No\nPenguins are birds, not cats [L1]." },
            finishReason: "stop",
            usage: { calls: 1, promptTokens: 50, completionTokens: 5, cachedTokens: 0, cost: 0.0001 },
          };
        },
      },
    });
    const pgStart = await penguinHarness.req("POST", "/api/games", { mode: "human", category: "animal" });
    const pgCookie = cookiePair(pgStart.headers.get("Set-Cookie"));
    const { id: pgId } = (await pgStart.json()) as { id: string };
    const pgTurn = await (await penguinHarness.req("POST", `/api/games/${pgId}/turn`, { text: "Cat" }, pgCookie)).json();
    expect(pgTurn.event).toMatchObject({ type: "question", turn: 1, question: "Cat", answer: "no" });
    expect(pgTurn.result).toBeUndefined();
  });

  it("retries up to 3 titles when Wikipedia fails or exceeds MAX_ARTICLE_CHARS and does not hold AI concurrency slots", async () => {
    const caps = new Caps();
    const h = harness({
      caps,
      pickTargets: () => [
        { title: "Missing Title", themes: ["a", "b"] },
        { title: "Huge Article", themes: ["a", "b"] },
        EIFFEL_TARGET,
      ],
    });
    const res = await h.req("POST", "/api/games", { mode: "human", category: "place" });
    expect(res.status).toBe(200);
    expect(caps.status("1.2.3.4").gamesLeft).toBe(19);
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
    expect((await h.req("POST", `/api/games/${id}/turn`, { text: "Hi?" })).status).toBe(403);
    expect((await h.req("POST", `/api/games/${id}/turn`, { text: "Hi?" }, "tq_human=wrong")).status).toBe(403);
    expect((await h.req("POST", `/api/games/${id}/give-up`, undefined, "tq_human=wrong")).status).toBe(403);

    // Invalid inputs -> 400
    expect((await h.req("POST", `/api/games/${id}/turn`, { text: "   " }, cookie)).status).toBe(400);
    expect((await h.req("POST", `/api/games/${id}/turn`, { text: "a".repeat(301) }, cookie)).status).toBe(400);

    // Concurrent turn -> 409 busy
    const first = h.req("POST", `/api/games/${id}/turn`, { text: "Turn 1?" }, cookie);
    await new Promise((r) => setTimeout(r, 10));
    const concurrent = await h.req("POST", `/api/games/${id}/turn`, { text: "Turn 1b?" }, cookie);
    expect(concurrent.status).toBe(409);
    releaseSlow();
    expect((await first).status).toBe(200);

    // Play turns 2..20 -> 20th turn ends with outcome "lost" and reveals title
    let lastBody: any;
    for (let turn = 2; turn <= 20; turn++) {
      const r = await h.req("POST", `/api/games/${id}/turn`, { text: `Turn ${turn}?` }, cookie);
      expect(r.status).toBe(200);
      lastBody = await r.json();
    }
    expect(lastBody.result).toMatchObject({ outcome: "lost", turnsUsed: 20, target: { title: "Eiffel Tower" } });

    // Further turns after game finished -> 409
    expect((await h.req("POST", `/api/games/${id}/turn`, { text: "Turn 21?" }, cookie)).status).toBe(409);
  });

  it("supports give-up revealing the secret and archiving", async () => {
    const h = harness();
    const startRes = await h.req("POST", "/api/games", { mode: "human", category: "place" });
    const cookie = cookiePair(startRes.headers.get("Set-Cookie"));
    const { id } = (await startRes.json()) as { id: string };

    await h.req("POST", `/api/games/${id}/turn`, { text: "Is it tall?" }, cookie);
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

  it("records error reports on live and finished human games without leaking the secret", async () => {
    const h = harness();
    const startRes = await h.req("POST", "/api/games", { mode: "human", category: "place" });
    const cookie = cookiePair(startRes.headers.get("Set-Cookie"));
    const { id } = (await startRes.json()) as { id: string };

    // Turn 1: question, Turn 2: bare-word non-winning input (routed to Answerer as question)
    expect((await h.req("POST", `/api/games/${id}/turn`, { text: "Is it in Europe?" }, cookie)).status).toBe(200);
    expect((await h.req("POST", `/api/games/${id}/turn`, { text: "Big Ben" }, cookie)).status).toBe(200);

    // Report Turn 1 while the game is still live
    const r1 = await h.req("POST", "/api/feedback", { gameId: id, turn: 1, text: "Wrong answer on turn 1" });
    expect(r1.status).toBe(200);
    const r1Body = await r1.text();
    expect(r1Body).toBe('{"ok":true}');
    expect(r1Body).not.toContain("Eiffel");

    // Report Turn 2 (routed to Answerer) and whole game while still live
    const r2 = await h.req("POST", "/api/feedback", { gameId: id, turn: 2, text: "Answerer error on turn 2" });
    expect(r2.status).toBe(200);
    const rWhole = await h.req("POST", "/api/feedback", { gameId: id, turn: null, text: "Whole game issue" });
    expect(rWhole.status).toBe(200);

    // Unanswered turn 3 rejected
    const rBad = await h.req("POST", "/api/feedback", { gameId: id, turn: 3, text: "Not asked yet" });
    expect(rBad.status).toBe(400);

    // Verify stored snapshots capture full server-side evidence (title, guesser="human", reason)
    const rows = await h.archive.feedback(id);
    expect(rows).toHaveLength(3);
    const byTurn = new Map(rows.map((r) => [r.turn, JSON.parse(r.snapshot_json)]));
    expect(byTurn.get(1)).toEqual({
      title: "Eiffel Tower",
      revid: 99,
      guesser: "human",
      answerer: ANSWERER_TIERS[0],
      turn: { turn: 1, kind: "question", question: "Is it in Europe?", answer: "yes", reason: "The Eiffel Tower is in Paris [L1]." },
    });
    expect(byTurn.get(2)).toEqual({
      title: "Eiffel Tower",
      revid: 99,
      guesser: "human",
      answerer: ANSWERER_TIERS[0],
      turn: { turn: 2, kind: "question", question: "Big Ben", answer: "yes", reason: "The Eiffel Tower is in Paris [L1]." },
    });
    expect(byTurn.get(null)).toEqual({
      title: "Eiffel Tower",
      revid: 99,
      guesser: "human",
      answerer: ANSWERER_TIERS[0],
    });

    // Finish the game and verify reporting still succeeds after archival
    expect((await h.req("POST", `/api/games/${id}/give-up`, undefined, cookie)).status).toBe(200);
    const rAfter = await h.req("POST", "/api/feedback", { gameId: id, turn: 1, text: "Post-game report" });
    expect(rAfter.status).toBe(200);
    expect(await h.archive.feedback(id)).toHaveLength(4);
  });

  it("rolls human Auto from Opus ($2) to Hydrogen ($2) to Haiku ($3) to 429, masks live StartEvent, ignores client model overrides, and keeps real model in D1/debug", async () => {
    const seenCalls: Array<{ model: string; effort?: string }> = [];
    let callCost = 0.01;
    const caps = new Caps();
    const h = harness({
      caps,
      rehydrateEachTurn: true,
      chat: {
        async chat(req) {
          seenCalls.push({ model: req.model, effort: req.reasoningEffort });
          return {
            message: { role: "assistant", content: "Yes\nThe Eiffel Tower is in Paris [L1]." },
            finishReason: "stop",
            usage: { calls: 1, promptTokens: 100, completionTokens: 10, cachedTokens: 0, cost: callCost },
          };
        },
      },
    });

    // Tier 1: starts on Opus@low ($2/day) and ignores any stale client-supplied model override
    const g1Res = await h.req("POST", "/api/games", { mode: "human", category: "place", answerer: "openai/gpt-5.6-sol" });
    expect(g1Res.status).toBe(200);
    const g1Cookie = cookiePair(g1Res.headers.get("Set-Cookie"));
    const { id: g1Id } = (await g1Res.json()) as { id: string };
    expect((await h.req("POST", `/api/games/${g1Id}/turn`, { text: "Is it in Europe?" }, g1Cookie)).status).toBe(200);
    expect(seenCalls).toEqual([{ model: "anthropic/claude-opus-5.5", effort: "low" }]);

    // Exhaust Opus's $2/day tier -> Hydrogen still has $2/day
    caps.addCost(2.0, "anthropic/claude-opus-5.5");
    // Already-started Opus Auto game keeps playing on Opus without mid-game budget abort (still billed)
    const g1AfterExhaust = await h.req("POST", `/api/games/${g1Id}/turn`, { text: "Is it metal?" }, g1Cookie);
    expect(g1AfterExhaust.status).toBe(200);
    expect(seenCalls.at(-1)).toEqual({ model: "anthropic/claude-opus-5.5", effort: "low" });
    expect(caps.snapshot().spentByModel?.["anthropic/claude-opus-5.5"]).toBeCloseTo(2.02, 6);

    // Give up g1 -> D1 & debug show real model ("anthropic/claude-opus-5.5") and result has answererAuto: true
    const g1GiveUp = await h.req("POST", `/api/games/${g1Id}/give-up`, undefined, g1Cookie);
    expect(g1GiveUp.status).toBe(200);
    const g1Result = ((await g1GiveUp.json()) as { result: GameResult }).result;
    expect(g1Result.answerer).toBe("anthropic/claude-opus-5.5");
    expect(g1Result.answererAuto).toBe(true);
    const g1Debug = await h.archive.game(g1Id);
    expect(g1Debug?.game.answerer).toBe("anthropic/claude-opus-5.5");
    expect(g1Debug?.result.answerer).toBe("anthropic/claude-opus-5.5");
    expect(g1Debug?.result.answererAuto).toBe(true);

    // Tier 2: new free Auto game rolls over to Hydrogen@low ($2/day)
    const gHRes = await h.req("POST", "/api/games", { mode: "human", category: "place" });
    expect(gHRes.status).toBe(200);
    const gHCookie = cookiePair(gHRes.headers.get("Set-Cookie"));
    const { id: gHId } = (await gHRes.json()) as { id: string };
    expect((await h.req("POST", `/api/games/${gHId}/turn`, { text: "Is it famous?" }, gHCookie)).status).toBe(200);
    expect(seenCalls.at(-1)).toEqual({ model: "google/gemini-4-hydrogen", effort: "low" });
    caps.addCost(2.0, "google/gemini-4-hydrogen");

    // Tier 3: new free Auto game rolls over to Haiku ($3/day, default effort)
    const g2Res = await h.req("POST", "/api/games", { mode: "human", category: "place" });
    expect(g2Res.status).toBe(200);
    const g2Cookie = cookiePair(g2Res.headers.get("Set-Cookie"));
    const { id: g2Id } = (await g2Res.json()) as { id: string };

    // Live SSE StartEvent masks Haiku as "auto"
    const sseRes = await h.req("GET", `/api/games/${g2Id}/events`);
    const reader = sseRes.body!.getReader();
    const { value } = await reader.read();
    await reader.cancel();
    const sseText = new TextDecoder().decode(value);
    expect(sseText).not.toContain("haiku");
    expect(sseText).not.toContain("anthropic");
    expect(parseSse(sseText)[0]).toMatchObject({ type: "start", id: g2Id, answerer: AUTO_ANSWERER, mode: "human" });

    // Haiku turns succeed mid-game
    callCost = 1.5;
    expect((await h.req("POST", `/api/games/${g2Id}/turn`, { text: "Is it tall?" }, g2Cookie)).status).toBe(200);
    expect(seenCalls.at(-1)).toEqual({ model: "anthropic/claude-haiku-5.5", effort: undefined });
    expect((await h.req("POST", `/api/games/${g2Id}/turn`, { text: "Is it in France?" }, g2Cookie)).status).toBe(200);
    expect(seenCalls.at(-1)).toEqual({ model: "anthropic/claude-haiku-5.5", effort: undefined });

    // Haiku has now spent $3.00 -> new free Auto games hit 429 daily_budget,
    // while the already-started Haiku game keeps playing on Haiku and still bills cost
    const g3Blocked = await h.req("POST", "/api/games", { mode: "human", category: "place" });
    expect(g3Blocked.status).toBe(429);
    expect(await g3Blocked.json()).toMatchObject({ error: "daily_budget" });

    callCost = 0.05;
    const g2Continue = await h.req("POST", `/api/games/${g2Id}/turn`, { text: "Is it iron?" }, g2Cookie);
    expect(g2Continue.status).toBe(200);
    expect(seenCalls.at(-1)).toEqual({ model: "anthropic/claude-haiku-5.5", effort: undefined });
    expect(caps.snapshot().spentByModel?.["anthropic/claude-haiku-5.5"]).toBeCloseTo(3.05, 6);

    // Finish g2 and verify D1 & debug record Haiku + answererAuto: true
    const g2End = await h.req("POST", `/api/games/${g2Id}/give-up`, undefined, g2Cookie);
    expect(g2End.status).toBe(200);
    const g2Debug = await h.archive.game(g2Id);
    expect(g2Debug?.game.answerer).toBe("anthropic/claude-haiku-5.5");
    expect(g2Debug?.result.answerer).toBe("anthropic/claude-haiku-5.5");
    expect(g2Debug?.result.answererAuto).toBe(true);
  });

  it("keeps human games playable past 2h idle, archives abandoned games at 24h expiry, serves them from /api/games/<id>, rejects later turns, and keeps public stats unchanged", async () => {
    const h = harness();
    const startRes = await h.req("POST", "/api/games", { mode: "human", category: "place" });
    expect(startRes.status).toBe(200);
    const cookie = cookiePair(startRes.headers.get("Set-Cookie"));
    const { id } = (await startRes.json()) as { id: string };

    expect((await h.req("POST", `/api/games/${id}/turn`, { text: "Is it in Europe?" }, cookie)).status).toBe(200);
    expect(await h.archive.result(id)).toBeNull();

    // Simulate DO alarm firing after >2h of inactivity (e.g. a pre-deploy 2h alarm): does NOT expire.
    const store = h.stores.get(id)!;
    const rehydrated = new GameRun(store, h.archive);
    const deadline = (await rehydrated.humanAlarm())!;
    expect(deadline).toBeGreaterThan(Date.now() + HUMAN_MAX_MS - 60_000);
    expect(await rehydrated.expireHuman(() => Date.now() + 3 * 60 * 60_000)).toEqual({ handled: true, again: deadline });
    expect(await h.archive.result(id)).toBeNull();
    // Game remains playable after >2h of inactivity.
    expect((await h.req("POST", `/api/games/${id}/turn`, { text: "Is it in France?" }, cookie)).status).toBe(200);

    // At the 24h deadline, DO alarm expires and archives the game as abandoned.
    expect(await rehydrated.expireHuman(() => deadline)).toEqual({ handled: true });

    // Subsequent turn and give-up fail cleanly as finished (409) without mutating the archive.
    const lateTurn = await h.req("POST", `/api/games/${id}/turn`, { text: "Is it tall?" }, cookie);
    expect(lateTurn.status).toBe(409);
    expect(await lateTurn.json()).toMatchObject({ error: "finished" });

    const lateGiveUp = await h.req("POST", `/api/games/${id}/give-up`, undefined, cookie);
    expect(lateGiveUp.status).toBe(409);
    expect(await lateGiveUp.json()).toMatchObject({ error: "finished" });

    // GET /api/games/<id> serves the archived abandoned forfeit, and /debug has the full transcript.
    const viewRes = await h.req("GET", `/api/games/${id}`, undefined, cookie);
    expect(viewRes.status).toBe(200);
    const view = await viewRes.json();
    expect(view).toMatchObject({
      status: "finished",
      result: {
        id,
        outcome: "forfeit",
        forfeitBy: "guesser",
        reason: "abandoned",
        turnsUsed: 2,
        target: { title: "Eiffel Tower" },
      },
    });

    const dbg = await h.archive.game(id);
    expect(dbg?.game.outcome).toBe("forfeit");
    expect(dbg?.game.turns_used).toBe(2);
    expect(dbg?.game.cost_usd).toBeGreaterThan(0);
    expect(dbg?.transcript?.answerer.turns).toHaveLength(2);
    expect(dbg?.transcript?.answerer.turns[0]?.question).toBe("Is it in Europe?");
    expect(dbg?.transcript?.answerer.turns[1]?.question).toBe("Is it in France?");

    // Public stats remain unaffected (exclude human & forfeit games).
    expect(await h.archive.stats("Eiffel Tower")).toEqual({ played: 0, stumped: 0, lastId: null, lastStumpedId: null });
  });
});

describe("You vs AI client invariants", () => {
  it('renders modelName("human") as "You" and modelName("auto") as "Auto"', () => {
    expect(modelName("human")).toBe("You");
    expect(modelName(AUTO_ANSWERER)).toBe("Auto");
  });

  it("uses sessionStorage nowhere and limits localStorage to two keys in Play.tsx: the turn-0 intro flag and the active human game", () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
        d.isDirectory() ? walk(join(dir, d.name)) : /\.(ts|tsx)$/.test(d.name) ? [join(dir, d.name)] : [],
      );
    for (const file of walk("web/src")) {
      const src = readFileSync(file, "utf8");
      expect(src, file).not.toMatch(/\bsessionStorage\b/);
      if (file !== "web/src/screens/Play.tsx") {
        expect(src, file).not.toMatch(/\blocalStorage\b/);
      } else {
        expect(src, file).toContain('SEEN_HUMAN_INTRO_KEY = "tq:seen-human-intro"');
        expect(src, file).toContain('ACTIVE_HUMAN_GAME_KEY = "tq:active-human-game"');
        expect([...src.matchAll(/"tq:[^"]*"/g)].map((m) => m[0]).sort()).toEqual(['"tq:active-human-game"', '"tq:seen-human-intro"']);
      }
    }
  });
});
