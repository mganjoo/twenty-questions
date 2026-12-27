import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { pendingJobs, runJobs, type Job } from "../src/bench/runner";
import { gameId, type StoredTarget } from "../src/bench/store";
import { MAX_BASH_ROUNDS, answererSystem } from "../src/engine/answerer";
import { COACHING_SYSTEM } from "../src/engine/coaching";
import type { JevClient } from "../src/engine/jev";
import { type ChatClient, type ChatRequest, type ChatResponse, KeyError, ModelError, SubrequestBudgetError, UnavailableError } from "../src/engine/chat";
import { ANSWERER_TIERS, GUESSER_TIERS } from "../src/engine/models";
import { OpenRouterClient } from "../src/engine/openrouter";
import { RECAP_SYSTEM } from "../src/engine/recap";
import { emptyUsage, type GameEvent, type GameResult } from "../src/engine/types";
import { Caps } from "../src/relay/caps";
import { debugTranscript, gameRow } from "../src/server/archive";
import type { StreamEvent } from "../src/server/events";
import { FAILOVER_PATIENCE_MS } from "../src/server/failover";
import { type GameConfig, GameRun, HUMAN_MAX_MS, type RunDeps, hashPlayToken } from "../src/server/runner";
import type { Transcript } from "../src/engine/types";
import { FakeUpstream } from "./fake-upstream";
import { MemoryStore, ScriptedClient, driveRun, reply, toolCall } from "./helpers";

const jev: JevClient = {
  async decide(_s, questions) {
    const answers = Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "noul" as const, noul: 0.01 }]));
    return { answers, usage: { ...emptyUsage(), calls: 1, cost: 0.0001 } };
  },
};

const config: GameConfig = {
  id: "g1",
  title: "Eiffel Tower",
  revid: 1,
  category: "place",
  redirects: ["Tour Eiffel"],
  article: "# Eiffel Tower\n\nA wrought-iron tower in Paris.\n",
  revealCategory: true,
  guesser: "google/gemini-4-hydrogen",
  answerer: "google/gemini-3.8-flash",
};

const ask = (q: string) => reply(null, [toolCall("ask_question", { question: q })]);
const guess = (g: string) => reply(null, [toolCall("make_guess", { guess: g })]);
const yes = () => reply("Yes\nIt's in Paris [L3].");
const no = () => reply("No\nNot that [L3].");

async function readSse(res: Response): Promise<Array<{ id: number; event: StreamEvent }>> {
  const text = await res.text();
  return text
    .split("\n\n")
    .filter((b) => b.startsWith("id: "))
    .map((b) => {
      const [idLine, dataLine] = b.split("\n");
      return { id: Number(idLine!.slice(4)), event: JSON.parse(dataLine!.slice(6)) };
    });
}

async function newGame(store = new MemoryStore()) {
  const run = new GameRun(store);
  await run.init(config);
  return { run, store };
}

describe("GameRun", () => {
  it("plays a game to a result and streams every step", async () => {
    const { run } = await newGame();
    const chat = new ScriptedClient([ask("Is it in Europe?"), yes(), guess("the Eiffel Tower")]);
    await driveRun(run, () => ({ chat, jev, callsPerSide: 45 }));

    const result = await run.result();
    expect(result).toMatchObject({ id: "g1", outcome: "won", turnsUsed: 2, guesser: config.guesser, answerer: config.answerer });
    expect(chat.requests.map((r) => r.model)).toEqual([config.guesser, config.answerer, config.guesser]);

    const events = (await readSse((await run.stream(-1))!)).map((m) => m.event);
    expect(events.map((e) => (e.type === "thinking" ? `thinking:${e.side}:${e.turn}` : e.type))).toEqual([
      "start",
      "thinking:guesser:1",
      "thinking:answerer:1",
      "question",
      "thinking:guesser:2",
      "thinking:judge:2",
      "guess",
      "result",
    ]);
    expect(events[3]).toMatchObject({ type: "question", turn: 1, question: "Is it in Europe?", answer: "yes", reason: "It's in Paris [L3]." });
    // Viewers show the question and the guess while they're being answered.
    expect(events[1]).not.toHaveProperty("text");
    expect(events[2]).toMatchObject({ side: "answerer", text: "Is it in Europe?" });
    expect(events[5]).toMatchObject({ side: "judge", text: "the Eiffel Tower" });
  });

  it("lets the answerer take the question when the question win check throws", async () => {
    const { run } = await newGame();
    const chat = new ScriptedClient([ask("Is it in Europe?"), yes(), guess("the Eiffel Tower")]);
    const down: JevClient = {
      async decide() {
        throw new Error("jev unavailable");
      },
    };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await driveRun(run, () => ({ chat, jev: down, callsPerSide: 45 }));

    expect(await run.result()).toMatchObject({ outcome: "won", turnsUsed: 2, events: [{ type: "question", answer: "yes" }, { type: "guess" }] });
    expect(chat.requests.map((r) => r.model)).toEqual([config.guesser, config.answerer, config.guesser]);
    expect(log).toHaveBeenCalledWith("question win check failed", { game: "g1", error: "jev unavailable" });
    log.mockRestore();
  });

  it("charges every call to the daily budget and ends with error when it runs out", async () => {
    const { run } = await newGame();
    const caps = new Caps({ dailyBudget: 0.0025, gamesPerVisitor: 5, callsPerGame: 45, judgeCallsPerVisitor: 10, reportsPerVisitor: 10 });
    const chat = new ScriptedClient([ask("Q1?"), yes(), ask("Q2?"), yes(), ask("Q3?")]);
    await driveRun(run, () => ({ chat, jev, budget: caps, callsPerSide: 45 }));

    expect(await run.result()).toMatchObject({ outcome: "error", reason: "free games are out of budget for today", turnsUsed: 2 });
    expect(chat.requests).toHaveLength(3);
    expect(caps.budgetLeft()).toBe(false);
  });

  it("caps model calls per side", async () => {
    const { run } = await newGame();
    const chat = new ScriptedClient([ask("Q1?"), yes(), ask("Q2?"), yes()]);
    await driveRun(run, () => ({ chat, jev, callsPerSide: 1 }));
    expect(await run.result()).toMatchObject({ outcome: "error", reason: "guesser went over 1 calls" });
  });

  it("gives a late viewer the events so far, then the live ones, and resumes after Last-Event-ID", async () => {
    const { run } = await newGame();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const script = [ask("Q1?"), yes(), guess("Tour Eiffel")];
    let n = 0;
    const chat: ChatClient = {
      async chat(_req: ChatRequest): Promise<ChatResponse> {
        if (n++ === 2) await gate;
        return script.shift()!;
      },
    };
    const playing = driveRun(run, () => ({ chat, jev, callsPerSide: 45 }));
    while (n < 3) await new Promise((r) => setTimeout(r, 1));

    const late = run.stream(-1);
    const resumed = run.stream(3);
    release();
    await playing;

    const all = await readSse((await late)!);
    expect(all.map((m) => m.id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(all.at(-1)!.event).toMatchObject({ type: "result", result: { outcome: "won" } });
    expect((await readSse((await resumed)!)).map((m) => m.id)).toEqual([4, 5, 6, 7]);
  });

  it("replays a finished game from storage after the object restarts", async () => {
    const { run, store } = await newGame();
    const chat = new ScriptedClient([guess("Eiffel Tower")]);
    await driveRun(run, () => ({ chat, jev, callsPerSide: 45 }));
    const fresh = new GameRun(store);
    const events = await readSse((await fresh.stream(-1))!);
    expect(events.at(-1)!.event).toMatchObject({ type: "result", result: { outcome: "won", turnsUsed: 1 } });
    await fresh.run(() => {
      throw new Error("should not replay");
    });
  });

  it("ends a game that was cut off midway with an error result", async () => {
    const { store } = await newGame();
    await store.put("status", "running");
    const run = new GameRun(store);
    await run.run(() => ({ chat: new ScriptedClient([]), jev, callsPerSide: 45 }));
    expect(await run.result()).toMatchObject({ outcome: "error", reason: "interrupted" });
  });

  it("ends a game as an error when depsFor throws (e.g. missing provider key) and redacts long reasons", async () => {
    const { run, store } = await newGame();
    await run.run(() => {
      throw new Error('model "openai/gpt-5.6-sol" is routed to "openai", but no "openai" client is configured');
    });
    expect(await store.get("status")).toBe("done");
    expect(await run.result()).toMatchObject({
      outcome: "error",
      reason: 'model "openai/gpt-5.6-sol" is routed to "openai", but no "openai" client is conf',
    });
  });

  it("redacts upstream error bodies on free games too and releases concurrency slot", async () => {
    const { run, store } = await newGame();
    const released: string[] = [];
    const failing = {
      chat: async () => {
        throw new Error("502: upstream org_secret_12345 failed\nstack trace");
      },
    };
    await run.run(() => ({
      chat: failing,
      jev,
      callsPerSide: 45,
      budget: {
        budgetLeft: () => true,
        addCost: () => {},
        releaseGame: (id) => void released.push(id),
      },
    }));
    expect(await store.get("status")).toBe("done");
    const res = await run.result();
    expect(res?.outcome).toBe("error");
    expect(res?.reason).toBe("unexpected");
    expect(res?.reason).not.toContain("org_secret_12345");
    expect(released).toEqual(["g1"]);
  });

  it("has no stream for an unknown game", async () => {
    expect(await new GameRun(new MemoryStore()).stream(-1)).toBeNull();
  });

  it("never stores a visitor IP in RunnerStore config or events", async () => {
    const store = new MemoryStore();
    const run = new GameRun(store);
    await run.init(config);
    const chat = new ScriptedClient([guess("Eiffel Tower")]);
    await driveRun(run, () => ({ chat, jev, callsPerSide: 45 }));

    const dump = JSON.stringify([...store.data.entries()]);
    expect(dump).not.toContain('"visitor"');
    expect(dump).not.toContain('"payer"');
  });

  it("sends real models on StartEvent and lets already-started AI and human Auto games finish after tier budgets fill while billing per-model spend", async () => {
    // 1. AI Auto game sends real models on StartEvent, finishes cleanly even when both tier budgets
    //    are crossed mid-game, bills per-model spend to both guesser and answerer, and keeps real models on GameResult.
    const aiCaps = new Caps({
      dailyBudget: 0.001,
      gamesPerVisitor: 5,
      callsPerGame: 45,
      judgeCallsPerVisitor: 10,
      reportsPerVisitor: 10,
      modelDailyBudgets: {
        "google/gemini-4-hydrogen": 0.0005,
        "anthropic/claude-haiku-5.5": 0.0005,
        "anthropic/claude-opus-5.5": 0.0005,
      },
    });
    const aiRun = new GameRun(new MemoryStore());
    await aiRun.init({
      ...config,
      id: "ai-auto",
      guesser: "google/gemini-4-hydrogen",
      answerer: "anthropic/claude-haiku-5.5",
      guesserAuto: true,
      answererAuto: true,
    });
    const aiChat = new ScriptedClient([ask("Is it in Europe?"), yes(), guess("Eiffel Tower")]);
    await driveRun(aiRun, () => ({ chat: aiChat, jev, budget: aiCaps, callsPerSide: 45 }));

    const aiEvents = (await readSse((await aiRun.stream(-1))!)).map((m) => m.event);
    expect(aiEvents[0]).toMatchObject({
      type: "start",
      id: "ai-auto",
      guesser: "google/gemini-4-hydrogen",
      answerer: "anthropic/claude-haiku-5.5",
    });

    const aiResult = await aiRun.result();
    expect(aiResult).toMatchObject({
      outcome: "won",
      turnsUsed: 2,
      guesser: "google/gemini-4-hydrogen",
      answerer: "anthropic/claude-haiku-5.5",
      guesserAuto: true,
      answererAuto: true,
    });
    expect(aiCaps.snapshot().spentByModel?.["google/gemini-4-hydrogen"]).toBeCloseTo(0.002, 6);
    expect(aiCaps.snapshot().spentByModel?.["anthropic/claude-haiku-5.5"]).toBeCloseTo(0.001, 6);
    expect(aiCaps.modelBudgetLeft("google/gemini-4-hydrogen")).toBe(false);
    expect(aiCaps.modelBudgetLeft("anthropic/claude-haiku-5.5")).toBe(false);

    // 2. Human Auto game pinned to Hydrogen (after Haiku is exhausted) keeps playing even after both
    //    global and Hydrogen's tier budget are exhausted mid-game (including multi-step bash tool calls),
    //    while still billing addCost(cost, model).
    const caps = new Caps({
      dailyBudget: 2,
      gamesPerVisitor: 5,
      callsPerGame: 45,
      judgeCallsPerVisitor: 10,
      reportsPerVisitor: 10,
      modelDailyBudgets: {
        "anthropic/claude-haiku-5.5": 3,
        "google/gemini-4-hydrogen": 0.0015,
      },
    });
    caps.addCost(3.1, "anthropic/claude-haiku-5.5");
    expect(caps.budgetLeft()).toBe(false);
    expect(caps.pickAnswererModel()).toBe("google/gemini-4-hydrogen");

    const token = "secret-play-token";
    const humanRun = new GameRun(new MemoryStore());
    await humanRun.init({
      ...config,
      id: "h-auto",
      guesser: "human",
      answerer: "google/gemini-4-hydrogen",
      answererAuto: true,
      mode: "human",
      playTokenHash: await hashPlayToken(token),
    });

    const humanJev: JevClient = {
      async decide() {
        return {
          answers: {
            is_guess: { type: "noul", noul: 0.05 },
            same: { type: "noul", noul: 0.05 },
          },
          usage: { ...emptyUsage(), calls: 1, cost: 0.0001 },
        };
      },
    };
    const humanChat = new ScriptedClient([
      // Turn 1: single answer call ($0.001) -> Hydrogen spent = 0.001 < 0.0015
      yes(),
      // Turn 2: bash tool call ($0.001 -> crosses 0.0015 mid-turn) + answer call ($0.001) -> still completes
      reply(null, [toolCall("bash", { command: "cat /article.md" })]),
      yes(),
      // Turn 3: starts after Hydrogen's tier budget is already exhausted -> still completes
      yes(),
    ]);

    const t1 = await humanRun.playTurn({ text: "Is it in Europe?", playToken: token }, () => ({
      chat: humanChat,
      jev: humanJev,
      budget: caps,
      callsPerSide: 45,
    }));
    expect(t1.ok).toBe(true);

    const t2 = await humanRun.playTurn({ text: "Is it tall?", playToken: token }, () => ({
      chat: humanChat,
      jev: humanJev,
      budget: caps,
      callsPerSide: 45,
    }));
    expect(t2.ok).toBe(true);
    expect(caps.modelBudgetLeft("google/gemini-4-hydrogen")).toBe(false);
    expect(caps.pickAnswererModel()).toBeNull();

    const t3 = await humanRun.playTurn({ text: "Is it metal?", playToken: token }, () => ({
      chat: humanChat,
      jev: humanJev,
      budget: caps,
      callsPerSide: 45,
    }));
    expect(t3.ok).toBe(true);
    expect(humanChat.requests).toHaveLength(4);
    expect(caps.snapshot().spentByModel?.["google/gemini-4-hydrogen"]).toBeCloseTo(0.004, 6);
  });
});

// Scripts replies per role and model, so a role can move to a model the other role also uses.
type Step = ChatResponse | Error;
class RoleClient implements ChatClient {
  readonly requests: Array<ChatRequest & { role: "guesser" | "answerer" }> = [];
  constructor(private readonly scripts: Record<string, Step[]>) {}
  async chat(req: ChatRequest): Promise<ChatResponse> {
    const role = req.tools?.some((t) => t.function.name === "bash") ? "answerer" : "guesser";
    this.requests.push({ ...structuredClone(req), role });
    const next = this.scripts[`${role}:${req.model}`]?.shift();
    if (!next) throw new Error(`script exhausted for ${role}:${req.model}`);
    if (next instanceof Error) throw next;
    return next;
  }
  calls(role: "guesser" | "answerer") {
    return this.requests.filter((r) => r.role === role).map((r) => r.model);
  }
}

const HAIKU = "anthropic/claude-haiku-5.5";
const HYDROGEN = "google/gemini-4-hydrogen";
const OPUS = "anthropic/claude-opus-5.5";
const outage = () => new UnavailableError([{ status: "503", body: "overloaded" }]);
const outOfCredit = () => new KeyError("key_out_of_credit");
const autoConfig: GameConfig = { ...config, id: "fo", guesser: HYDROGEN, answerer: OPUS, guesserAuto: true, answererAuto: true };

async function autoGame(overrides: Partial<GameConfig> = {}) {
  let transcript: Transcript | undefined;
  const run = new GameRun(new MemoryStore(), {
    async save(_c, _r, t) {
      transcript = t;
    },
  });
  await run.init({ ...autoConfig, ...overrides });
  return { run, transcript: () => transcript };
}

const freeDeps = (chat: ChatClient, caps: Caps): RunDeps => ({
  chat,
  jev,
  budget: caps,
  callsPerSide: 45,
  fallback: { guesser: GUESSER_TIERS, answerer: ANSWERER_TIERS },
});

describe("mid-game model failover", () => {
  it("hands the answerer to the next tier on a key error, seeds wrong guesses, keeps usage and transcript, and trips the breaker", async () => {
    const { run, transcript } = await autoGame();
    const caps = new Caps();
    const chat = new RoleClient({
      [`guesser:${HYDROGEN}`]: [ask("Is it in Europe?"), guess("the Louvre"), ask("Is it tall?"), ask("Is it metal?"), guess("the Eiffel Tower")],
      [`answerer:${OPUS}`]: [yes(), outOfCredit()],
      [`answerer:${HYDROGEN}`]: [yes(), yes()],
    });
    await driveRun(run, () => freeDeps(chat, caps));

    const result = await run.result();
    expect(result).toMatchObject({ outcome: "won", turnsUsed: 5, guesser: HYDROGEN, answerer: HYDROGEN, answererAuto: true });
    expect(chat.calls("answerer")).toEqual([OPUS, OPUS, HYDROGEN, HYDROGEN]);
    // Both Opus and Hydrogen answerers run at low reasoning effort.
    expect(chat.requests.filter((r) => r.role === "answerer").map((r) => [r.model, r.reasoningEffort])).toEqual([
      [OPUS, "low"],
      [OPUS, "low"],
      [HYDROGEN, "low"],
      [HYDROGEN, "low"],
    ]);
    // Only replies that came back are billed: one on Opus, two on Hydrogen.
    expect(result!.usage.answerer.calls).toBe(3);
    expect(caps.snapshot().spentByModel?.[OPUS]).toBeCloseTo(0.001, 6);

    // The new answerer starts clean, told only about the wrong guess so far.
    const first = chat.requests.find((r) => r.role === "answerer" && r.model === HYDROGEN)!;
    expect(first.messages.slice(1)).toEqual([{ role: "user", content: '(The player guessed "the Louvre"; that was wrong.)\nIs it tall?' }]);

    // Every turn stays in the transcript, the failed one included.
    expect(transcript()!.answerer.turns.map((t) => t.question)).toEqual(["Is it in Europe?", "Is it tall?", "Is it tall?", "Is it metal?"]);

    // New games skip Opus for the rest of the day.
    expect(caps.modelUsable(OPUS)).toBe(false);
    expect(caps.pickAnswererModel()).toBe(HYDROGEN);

    // Persisted SSE stream records the starting models and the mid-game answerer handoff.
    const streamEvents = (await readSse((await run.stream(-1))!)).map((m) => m.event);
    expect(streamEvents[0]).toMatchObject({ type: "start", guesser: HYDROGEN, answerer: OPUS });
    expect(streamEvents.filter((e) => e.type === "model")).toEqual([{ type: "model", side: "answerer", model: HYDROGEN }]);
  });

  it("hands over on a content refusal without tripping the breaker", async () => {
    const { run } = await autoGame();
    const caps = new Caps();
    const chat = new RoleClient({
      [`guesser:${HYDROGEN}`]: [ask("Is it in Europe?"), guess("the Eiffel Tower")],
      [`answerer:${OPUS}`]: [new ModelError("refused (content_filter)")],
      [`answerer:${HYDROGEN}`]: [yes()],
    });
    await driveRun(run, () => freeDeps(chat, caps));

    expect(await run.result()).toMatchObject({ outcome: "won", answerer: HYDROGEN });
    expect(caps.modelUsable(OPUS)).toBe(true);
  });

  it("hands the guesser over with a plain-text recap: no other vendor's reasoning or tool-call ids", async () => {
    const { run, transcript } = await autoGame();
    const caps = new Caps();
    const withReasoning = (r: ChatResponse): ChatResponse => ({
      ...r,
      message: { ...r.message, reasoning: "thinking", reasoning_details: [{ type: "reasoning.encrypted", data: "opaque" }] },
    });
    const firstAsk = withReasoning(ask("Is it in Europe?"));
    const chat = new RoleClient({
      [`guesser:${HYDROGEN}`]: [firstAsk, outage()],
      [`guesser:${OPUS}`]: [ask("Is it tall?"), guess("the Eiffel Tower")],
      [`answerer:${OPUS}`]: [yes(), yes()],
    });
    await driveRun(run, () => freeDeps(chat, caps));

    const result = await run.result();
    expect(result).toMatchObject({ outcome: "won", turnsUsed: 3, guesser: OPUS, answerer: OPUS });
    expect(chat.calls("guesser")).toEqual([HYDROGEN, HYDROGEN, OPUS, OPUS]);
    expect(result!.usage.guesser.calls).toBe(3);

    const handoff = chat.requests.find((r) => r.role === "guesser" && r.model === OPUS)!;
    expect(handoff.messages).toHaveLength(2);
    expect(handoff.messages[0]!.role).toBe("system");
    expect(handoff.messages[1]).toEqual({
      role: "user",
      content: "I'm thinking of something in the category: place. Start asking. You have 20 turns.\n\nThe game so far:\n1. Q: Is it in Europe? -> Yes.\n\nYour move. (19 turns left.)",
    });
    const sent = JSON.stringify(chat.requests.filter((r) => r.role === "guesser" && r.model === OPUS).map((r) => r.messages));
    expect(sent).not.toContain("reasoning");
    expect(sent).not.toContain("opaque");
    expect(sent).not.toContain(`"${firstAsk.message.tool_calls![0]!.id}"`);

    // The transcript keeps the first guesser's messages ahead of the new one's.
    const g = transcript()!.guesser;
    expect(g.filter((m) => m.role === "system")).toHaveLength(2);
    expect(JSON.stringify(g)).toContain("opaque");

    // Hydrogen sits out a cooldown, so the next game starts on Opus.
    expect(caps.pickGuesserModel()).toBe(OPUS);

    // Persisted SSE stream records the starting models and the mid-game guesser handoff.
    const streamEvents = (await readSse((await run.stream(-1))!)).map((m) => m.event);
    expect(streamEvents[0]).toMatchObject({ type: "start", guesser: HYDROGEN, answerer: OPUS });
    expect(streamEvents.filter((e) => e.type === "model")).toEqual([{ type: "model", side: "guesser", model: OPUS }]);
  });

  it("ends as an error once every model in the role's list has failed the same turn", async () => {
    const { run } = await autoGame();
    const caps = new Caps();
    const chat = new RoleClient({
      [`guesser:${HYDROGEN}`]: [ask("Is it in Europe?")],
      [`answerer:${OPUS}`]: [outOfCredit()],
      [`answerer:${HYDROGEN}`]: [outOfCredit()],
      [`answerer:${HAIKU}`]: [outOfCredit()],
    });
    await driveRun(run, () => freeDeps(chat, caps));

    expect(await run.result()).toMatchObject({ outcome: "error", reason: "no answerer model left to fall back to", turnsUsed: 1 });
    expect(chat.calls("answerer")).toEqual([OPUS, HYDROGEN, HAIKU]);
    expect(caps.pickAnswererModel()).toBeNull();
  });

  it("skips fallbacks the breaker has already tripped", async () => {
    const { run } = await autoGame();
    const caps = new Caps();
    caps.markModelUnavailable(OPUS, "outage");
    const chat = new RoleClient({
      [`guesser:${HYDROGEN}`]: [outage()],
      [`guesser:${HAIKU}`]: [guess("the Eiffel Tower")],
    });
    await driveRun(run, () => freeDeps(chat, caps));

    expect(await run.result()).toMatchObject({ outcome: "won", guesser: HAIKU });
    expect(chat.calls("guesser")).toEqual([HYDROGEN, HAIKU]);
  });

  it("leaves roles the player picked alone", async () => {
    const { run } = await autoGame({ guesserAuto: false, answererAuto: false });
    const caps = new Caps();
    const chat = new RoleClient({
      [`guesser:${HYDROGEN}`]: [ask("Is it in Europe?")],
      [`answerer:${OPUS}`]: [outOfCredit()],
    });
    await driveRun(run, () => freeDeps(chat, caps));

    expect(await run.result()).toMatchObject({ outcome: "error", answerer: OPUS });
    expect(chat.calls("answerer")).toEqual([OPUS]);
  });

  it("hands a human game's answerer over mid-game, keeps it there, streams & persists the switch, and reports a clean error when nothing is left", async () => {
    const token = "tok";
    const store = new MemoryStore();
    const run = new GameRun(store);
    await run.init({ ...config, id: "h-fo", guesser: "human", answerer: OPUS, answererAuto: true, mode: "human", playTokenHash: await hashPlayToken(token) });
    const caps = new Caps();
    const questionJev: JevClient = {
      async decide() {
        return { answers: { is_guess: { type: "noul", noul: 0.05 }, same: { type: "noul", noul: 0.05 } }, usage: { ...emptyUsage(), calls: 1, cost: 0.0001 } };
      },
    };
    const chat = new RoleClient({
      [`answerer:${OPUS}`]: [yes(), outOfCredit()],
      [`answerer:${HYDROGEN}`]: [yes(), yes(), outage()],
      [`answerer:${HAIKU}`]: [outage()],
    });
    const deps = (): RunDeps => ({ ...freeDeps(chat, caps), jev: questionJev });

    // Open a live SSE subscriber before turns run to observe live model handoff events.
    const liveStream = (await run.stream(-1))!;
    const liveReader = liveStream.body!.getReader();
    const dec = new TextDecoder();
    const liveEvents: StreamEvent[] = [];
    let buf = "";
    const pumpLive = (async () => {
      for (;;) {
        const { done, value } = await liveReader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (;;) {
          const idx = buf.indexOf("\n\n");
          if (idx === -1) break;
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = chunk.split("\n").find((l) => l.startsWith("data: "));
          if (dataLine) liveEvents.push(JSON.parse(dataLine.slice("data: ".length)) as StreamEvent);
        }
      }
    })();

    expect(await run.playTurn({ text: "Is it in Europe?", playToken: token }, deps)).toMatchObject({ ok: true });
    expect(await run.playTurn({ text: "Is it tall?", playToken: token }, deps)).toMatchObject({ ok: true, event: { answer: "yes" } });
    expect(await run.playTurn({ text: "Is it metal?", playToken: token }, deps)).toMatchObject({ ok: true });
    expect(chat.calls("answerer")).toEqual([OPUS, OPUS, HYDROGEN, HYDROGEN]);

    // A fresh reload mid-game replays start(OPUS), model(answerer -> HYDROGEN), and all 3 turns.
    const reloaded = new GameRun(store);
    const reloadRes = (await reloaded.stream(-1))!;
    const reloadReader = reloadRes.body!.getReader();
    let reloadRaw = "";
    while (!reloadRaw.includes('"turn":3')) {
      const { done, value } = await reloadReader.read();
      if (done) break;
      reloadRaw += dec.decode(value, { stream: true });
    }
    await reloadReader.cancel();
    const reloadEvents = reloadRaw
      .split("\n\n")
      .map((c) => c.split("\n").find((l) => l.startsWith("data: ")))
      .filter((l): l is string => !!l)
      .map((l) => JSON.parse(l.slice("data: ".length)) as StreamEvent);
    expect(reloadEvents[0]).toMatchObject({ type: "start", guesser: "human", answerer: OPUS, mode: "human" });
    expect(reloadEvents.filter((e) => e.type === "model")).toEqual([{ type: "model", side: "answerer", model: HYDROGEN }]);

    // Hydrogen and Haiku go down too and Opus is out of credit: the turn fails without using it up.
    const failed = await run.playTurn({ text: "Is it old?", playToken: token }, deps);
    expect(failed).toEqual({ ok: false, code: "unavailable", message: "Couldn't get an answer right now." });
    expect(chat.calls("answerer")).toEqual([OPUS, OPUS, HYDROGEN, HYDROGEN, HYDROGEN, HAIKU]);
    expect(chat.requests.filter((r) => r.role === "answerer").map((r) => [r.model, r.reasoningEffort])).toEqual([
      [OPUS, "low"],
      [OPUS, "low"],
      [HYDROGEN, "low"],
      [HYDROGEN, "low"],
      [HYDROGEN, "low"],
      [HAIKU, undefined],
    ]);

    const gaveUp = await run.giveUp(token);
    expect(gaveUp).toMatchObject({ ok: true, result: { turnsUsed: 3, answerer: HYDROGEN, usage: { answerer: { calls: 3 } } } });
    await pumpLive;

    // Live subscriber saw the handoff to Hydrogen, the transient attempt on Haiku, and the revert back to Hydrogen;
    // persisted events only recorded the committed handoff to Hydrogen.
    expect(liveEvents.filter((e) => e.type === "model")).toEqual([
      { type: "model", side: "answerer", model: HYDROGEN },
      { type: "model", side: "answerer", model: HYDROGEN },
      { type: "model", side: "answerer", model: HAIKU },
      { type: "model", side: "answerer", model: HYDROGEN },
    ]);
    const finalPersisted = (await readSse((await new GameRun(store).stream(-1))!)).map((m) => m.event);
    expect(finalPersisted.filter((e) => e.type === "model")).toEqual([{ type: "model", side: "answerer", model: HYDROGEN }]);
  });

  it("uses the unified answererSystem prompt across human and AI modes (initial, fallback, debug, forfeit)", async () => {
    const lines = config.article.split("\n").length;
    const prompt = answererSystem(config, lines);
    expect(prompt).toContain("A question may also be shorthand");

    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1. Human mode: initial answerer, mid-game fallback spawn, live debugSnapshot, and giveUp transcript all use the unified prompt.
      const token = "tok-shorthand";
      let humanTranscript: Transcript | undefined;
      const humanRun = new GameRun(new MemoryStore(), {
        async save(_c, _r, t) {
          humanTranscript = t;
        },
      });
      await humanRun.init({
        ...config,
        id: "h-shorthand",
        guesser: "human",
        answerer: OPUS,
        answererAuto: true,
        mode: "human",
        playTokenHash: await hashPlayToken(token),
      });
      const questionJev: JevClient = {
        async decide() {
          return { answers: { is_guess: { type: "noul", noul: 0.05 }, same: { type: "noul", noul: 0.05 } }, usage: { ...emptyUsage(), calls: 1, cost: 0.0001 } };
        },
      };
      const humanChat = new RoleClient({
        [`answerer:${OPUS}`]: [yes(), outOfCredit()],
        [`answerer:${HYDROGEN}`]: [no()],
      });
      const humanDeps = (): RunDeps => ({ ...freeDeps(humanChat, new Caps()), jev: questionJev });

      expect(await humanRun.playTurn({ text: "Tower", playToken: token }, humanDeps)).toMatchObject({ ok: true, event: { type: "question", answer: "yes" } });
      expect(await humanRun.playTurn({ text: "Big Ben", playToken: token }, humanDeps)).toMatchObject({ ok: true, event: { type: "question", answer: "no" } });

      const humanAnsReqs = humanChat.requests.filter((r) => r.role === "answerer");
      expect(humanAnsReqs.map((r) => r.model)).toEqual([OPUS, OPUS, HYDROGEN]);
      for (const req of humanAnsReqs) {
        expect(req.messages[0]).toEqual({ role: "system", content: prompt });
      }

      const liveDebug = await humanRun.debugSnapshot();
      expect(liveDebug?.transcript?.answerer.system).toBe(prompt);

      expect(await humanRun.giveUp(token)).toMatchObject({ ok: true });
      expect(humanTranscript?.answerer.system).toBe(prompt);

      // 2. AI vs AI mode (including mid-game answerer fallback): uses the same unified prompt.
      const { run: aiRun, transcript: aiTranscript } = await autoGame({ id: "ai-shorthand" });
      const aiChat = new RoleClient({
        [`guesser:${HYDROGEN}`]: [ask("Is it in Europe?"), ask("Is it tall?"), guess("Eiffel Tower")],
        [`answerer:${OPUS}`]: [yes(), outOfCredit()],
        [`answerer:${HYDROGEN}`]: [yes()],
      });
      const aiCaps = new Caps();
      await driveRun(aiRun, () => freeDeps(aiChat, aiCaps));
      expect(await aiRun.result()).toMatchObject({ outcome: "won", answerer: HYDROGEN });

      const aiAnsReqs = aiChat.requests.filter((r) => r.role === "answerer");
      expect(aiAnsReqs.map((r) => r.model)).toEqual([OPUS, OPUS, HYDROGEN]);
      for (const req of aiAnsReqs) {
        expect(req.messages[0]).toEqual({ role: "system", content: prompt });
      }
      expect(aiTranscript()?.answerer.system).toBe(prompt);
    } finally {
      errors.mockRestore();
    }
  });

  it("uses FAILOVER_PATIENCE_MS only while a usable fallback remains, and omits it on the last model or without failover", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1. Guesser walks all 3 tiers: Hydrogen (has fallbacks) -> 15s, Opus (Haiku remains) -> 15s, Haiku (last) -> undefined.
      //    Because Hydrogen and Opus were tripped by the guesser, an answerer on Haiku has no usable fallback left -> undefined.
      const { run } = await autoGame({ answerer: HAIKU });
      const caps = new Caps();
      const chat = new RoleClient({
        [`guesser:${HYDROGEN}`]: [outage()],
        [`guesser:${OPUS}`]: [outage()],
        [`guesser:${HAIKU}`]: [ask("Is it in Europe?"), guess("the Eiffel Tower")],
        [`answerer:${HAIKU}`]: [yes()],
      });
      await driveRun(run, () => freeDeps(chat, caps));
      expect(await run.result()).toMatchObject({ outcome: "won", guesser: HAIKU, answerer: HAIKU });

      expect(chat.requests.filter((r) => r.role === "guesser").map((r) => [r.model, r.patienceMs])).toEqual([
        [HYDROGEN, FAILOVER_PATIENCE_MS],
        [OPUS, FAILOVER_PATIENCE_MS],
        [HAIKU, undefined],
        [HAIKU, undefined],
      ]);
      expect(chat.requests.filter((r) => r.role === "answerer").map((r) => [r.model, r.patienceMs])).toEqual([[HAIKU, undefined]]);

      // 2. Answerer walks its 3 tiers: Opus -> 15s, Hydrogen -> 15s, Haiku (last) -> undefined on both this turn and the next.
      const { run: ansRun } = await autoGame({ id: "ans-fo" });
      const ansChat = new RoleClient({
        [`guesser:${HYDROGEN}`]: [ask("Is it in Europe?"), ask("Is it tall?"), guess("the Eiffel Tower")],
        [`answerer:${OPUS}`]: [outage()],
        [`answerer:${HYDROGEN}`]: [outage()],
        [`answerer:${HAIKU}`]: [yes(), yes()],
      });
      const ansCaps = new Caps();
      await driveRun(ansRun, () => freeDeps(ansChat, ansCaps));
      expect(await ansRun.result()).toMatchObject({ outcome: "won", guesser: HYDROGEN, answerer: HAIKU });
      expect(ansChat.requests.filter((r) => r.role === "answerer").map((r) => [r.model, r.patienceMs])).toEqual([
        [OPUS, FAILOVER_PATIENCE_MS],
        [HYDROGEN, FAILOVER_PATIENCE_MS],
        [HAIKU, undefined],
        [HAIKU, undefined],
      ]);

      // 3. When failover is disabled (non-auto), patienceMs is omitted even when fallback lists exist.
      const { run: nonAuto } = await autoGame({ id: "no-fo", guesserAuto: false, answererAuto: false });
      const nonAutoChat = new RoleClient({
        [`guesser:${HYDROGEN}`]: [ask("Is it in Europe?"), guess("the Eiffel Tower")],
        [`answerer:${OPUS}`]: [yes()],
      });
      const nonAutoCaps = new Caps();
      await driveRun(nonAuto, () => freeDeps(nonAutoChat, nonAutoCaps));
      expect(nonAutoChat.requests.every((r) => !("patienceMs" in r))).toBe(true);

      // 4. When all other candidates are already tripped before the turn starts, patienceMs is omitted.
      const { run: lastOnly } = await autoGame({ id: "last-only" });
      const trippedCaps = new Caps();
      trippedCaps.markModelUnavailable(OPUS, "outage");
      trippedCaps.markModelUnavailable(HAIKU, "outage");
      const lastChat = new RoleClient({
        [`guesser:${HYDROGEN}`]: [guess("the Eiffel Tower")],
      });
      await driveRun(lastOnly, () => freeDeps(lastChat, trippedCaps));
      expect(lastChat.requests).toHaveLength(1);
      expect("patienceMs" in lastChat.requests[0]!).toBe(false);
    } finally {
      errors.mockRestore();
    }
  });

  it("caps 429/5xx retries at 15s and hands off promptly in AI and human modes, keeping 120s on the last model", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1. AI mode: Hydrogen hits 429 on turn 1 -> retries cap at 15s, hands off to Opus and wins.
      let tAi = 0;
      const elapsedByModel: Record<string, number> = {};
      const fakeAi = new FakeUpstream();
      fakeAi.questions = 1;
      fakeAi.guess = "Eiffel Tower";
      const aiFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/chat/")) {
          const body = JSON.parse(init!.body as string);
          if (body.model === HYDROGEN) return new Response("quota exceeded", { status: 429 });
        }
        return fakeAi.fetch(input, init);
      }) as typeof globalThis.fetch;
      const aiClient = new OpenRouterClient({
        apiKey: "k",
        baseUrl: "http://fake/openrouter",
        fetch: aiFetch,
        patienceMs: 120_000,
        now: () => tAi,
        random: () => 0.5,
        sleep: async (ms) => {
          tAi += ms;
        },
      });
      const trackingAiClient: ChatClient = {
        async chat(req, signal, onRetry) {
          const start = tAi;
          try {
            return await aiClient.chat(req, signal, onRetry);
          } finally {
            elapsedByModel[req.model] = (elapsedByModel[req.model] ?? 0) + (tAi - start);
          }
        },
      };
      const { run: aiRun } = await autoGame({ id: "ai-fast-fo" });
      const aiFastCaps = new Caps();
      await driveRun(aiRun, () => freeDeps(trackingAiClient, aiFastCaps));
      expect(await aiRun.result()).toMatchObject({ outcome: "won", guesser: OPUS, answerer: OPUS });
      expect(elapsedByModel[HYDROGEN]).toBe(FAILOVER_PATIENCE_MS);

      // 2. AI mode with no fallback configured: 503 retries run the full 120s client patience.
      let tNoFo = 0;
      const noFoClient = new OpenRouterClient({
        apiKey: "k",
        baseUrl: "http://fake/openrouter",
        fetch: (async () => new Response("down", { status: 503 })) as unknown as typeof globalThis.fetch,
        patienceMs: 120_000,
        now: () => tNoFo,
        random: () => 0.5,
        sleep: async (ms) => void (tNoFo += ms),
      });
      const { run: noFoRun } = await autoGame({ id: "ai-full-patience", guesserAuto: false, answererAuto: false });
      await driveRun(noFoRun, () => ({ chat: noFoClient, jev, callsPerSide: 45 }));
      expect(tNoFo).toBe(120_000);

      // 3. Human (Me) mode: Opus hits 429 -> caps at 15s and hands off to Hydrogen;
      //    next turn when both Hydrogen (15s) and Haiku (last, 120s) hit 503 runs 15s + 120s.
      let tHuman = 0;
      let restDown = false;
      const fakeHuman = new FakeUpstream();
      const humanFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/chat/")) {
          const body = JSON.parse(init!.body as string);
          if (body.model === OPUS) return new Response("rate limited", { status: 429 });
          if ((body.model === HYDROGEN || body.model === HAIKU) && restDown) return new Response("overloaded", { status: 503 });
        }
        return fakeHuman.fetch(input, init);
      }) as typeof globalThis.fetch;
      const humanClient = new OpenRouterClient({
        apiKey: "k",
        baseUrl: "http://fake/openrouter",
        fetch: humanFetch,
        patienceMs: 120_000,
        now: () => tHuman,
        random: () => 0.5,
        sleep: async (ms) => void (tHuman += ms),
      });
      const token = "tok-patience";
      const humanRun = new GameRun(new MemoryStore());
      await humanRun.init({
        ...config,
        id: "h-patience",
        guesser: "human",
        answerer: OPUS,
        answererAuto: true,
        mode: "human",
        playTokenHash: await hashPlayToken(token),
      });
      const humanCaps = new Caps();
      const questionJev: JevClient = {
        async decide() {
          return { answers: { is_guess: { type: "noul", noul: 0.05 }, same: { type: "noul", noul: 0.05 } }, usage: { ...emptyUsage(), calls: 1, cost: 0.0001 } };
        },
      };
      const humanDeps = (): RunDeps => ({ ...freeDeps(humanClient, humanCaps), jev: questionJev });

      const turn1 = await humanRun.playTurn({ text: "Is it in Europe?", playToken: token }, humanDeps);
      expect(turn1).toMatchObject({ ok: true, event: { type: "question", answer: "yes" } });
      expect(tHuman).toBe(FAILOVER_PATIENCE_MS);

      // Opus is tripped; Hydrogen gets 15s (Haiku still usable) and Haiku (last) gets the full 120s.
      const beforeTurn2 = tHuman;
      restDown = true;
      const turn2 = await humanRun.playTurn({ text: "Is it tall?", playToken: token }, humanDeps);
      expect(turn2).toEqual({ ok: false, code: "unavailable", message: "Couldn't get an answer right now." });
      expect(tHuman - beforeTurn2).toBe(FAILOVER_PATIENCE_MS + 120_000);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("human game 24h expiry", () => {
  const token = "human-expiry-token";
  const humanJev: JevClient = {
    async decide(state) {
      const raw = String((state as { player_input?: string }).player_input ?? "");
      const isGuess = !raw.endsWith("?");
      return {
        answers: {
          is_guess: { type: "noul", noul: isGuess ? 0.95 : 0.05 },
          same: { type: "noul", noul: 0.05 },
        },
        usage: { calls: 1, promptTokens: 50, completionTokens: 1, cachedTokens: 0, cost: 0.0001 },
      };
    },
  };

  async function startHuman(t0: number, id = "h-exp") {
    const store = new MemoryStore();
    const saved: Array<{ config: GameConfig; result: GameResult; transcript?: Transcript }> = [];
    const archive = {
      async save(c: GameConfig, r: GameResult, t?: Transcript) {
        saved.push({ config: c, result: r, transcript: t });
      },
    };
    const run = new GameRun(store, archive);
    const alarmAt = await run.init(
      {
        ...config,
        id,
        guesser: "human",
        answerer: HAIKU,
        answererAuto: true,
        mode: "human",
        playTokenHash: await hashPlayToken(token),
      },
      () => t0,
    );
    return { run, store, archive, saved, alarmAt };
  }

  it("schedules a 24h alarm, stays playable past 2h idle, and archives turns/usage/transcript on rehydrated expiry", async () => {
    const t0 = 1_700_000_000_000;
    const { run, store, archive, saved, alarmAt } = await startHuman(t0);
    expect(alarmAt).toBe(t0 + HUMAN_MAX_MS);
    expect(await run.humanAlarm()).toBe(t0 + HUMAN_MAX_MS);

    const chat = new ScriptedClient([yes(), no()]);
    const deps = (): RunDeps => ({ chat, jev: humanJev, callsPerSide: 45 });

    // Turn 1 at +1h keeps the same 24h deadline.
    const t1 = t0 + 60 * 60_000;
    expect(await run.playTurn({ text: "Is it in Europe?", playToken: token }, deps, () => t1)).toMatchObject({ ok: true, event: { type: "question", turn: 1 } });
    expect(await run.humanAlarm()).toBe(t0 + HUMAN_MAX_MS);

    // Alarms at +2h and +10h (well past 2h of inactivity) do not expire; they reschedule for +24h.
    expect(await run.expireHuman(() => t0 + 2 * 60 * 60_000)).toEqual({ handled: true, again: t0 + HUMAN_MAX_MS });
    expect(await run.expireHuman(() => t0 + 10 * 60 * 60_000)).toEqual({ handled: true, again: t0 + HUMAN_MAX_MS });
    expect(await store.get("status")).toBe("human");
    expect(saved).toHaveLength(0);

    // Turn 2 after 11h of inactivity (non-winning bare input routed to Answerer) still succeeds; deadline stays at +24h.
    const t2 = t0 + 12 * 60 * 60_000;
    expect(await run.playTurn({ text: "Big Ben", playToken: token }, deps, () => t2)).toMatchObject({
      ok: true,
      event: { type: "question", turn: 2, question: "Big Ben", answer: "no" },
    });
    expect(await run.humanAlarm()).toBe(t0 + HUMAN_MAX_MS);

    // Simulate DO eviction before expiry: a fresh GameRun handles the alarm at +24h.
    const rehydrated = new GameRun(store, archive);
    const tExpire = t0 + HUMAN_MAX_MS;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await rehydrated.expireHuman(() => tExpire)).toEqual({ handled: true });
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }

    expect(await store.get("status")).toBe("done");
    expect(await rehydrated.humanAlarm()).toBeUndefined();
    expect(saved).toHaveLength(1);
    expect(saved[0]!.result).toMatchObject({
      id: "h-exp",
      outcome: "forfeit",
      forfeitBy: "guesser",
      reason: "abandoned",
      turnsUsed: 2,
      answerer: HAIKU,
      answererAuto: true,
      target: { title: "Eiffel Tower" },
      durationMs: HUMAN_MAX_MS,
      startedAt: new Date(t0).toISOString(),
    });
    expect(saved[0]!.result.events).toHaveLength(2);
    expect(saved[0]!.result.events[0]).toMatchObject({ type: "question", question: "Is it in Europe?", answer: "yes", reason: "It's in Paris [L3]." });
    expect(saved[0]!.result.events[1]).toMatchObject({ type: "question", question: "Big Ben", answer: "no", reason: "Not that [L3]." });
    expect(saved[0]!.result.usage.answerer.calls).toBe(2);
    expect(saved[0]!.result.usage.answerer.cost).toBeGreaterThan(0);
    expect(saved[0]!.result.usage.judge.calls).toBe(2);
    expect(saved[0]!.result.usage.judge.cost).toBeCloseTo(0.0002, 8);
    expect(saved[0]!.transcript).toMatchObject({
      guesser: [],
      answerer: { turns: [{ question: "Is it in Europe?" }, { question: "Big Ben" }] },
    });
    expect(saved[0]!.transcript!.answerer.system).toContain("Eiffel Tower");

    // Replayed SSE stream keeps start + turns + result intact without overwriting e:00000.
    const sseEvents = (await readSse((await rehydrated.stream(-1))!)).map((m) => m.event);
    expect(sseEvents.map((e) => e.type)).toEqual(["start", "question", "question", "result"]);

    // Subsequent turns, give-ups, and duplicate alarms fail/no-op cleanly without mutating the archive.
    expect(await rehydrated.playTurn({ text: "Is it tall?", playToken: token }, deps)).toMatchObject({ ok: false, code: "finished" });
    expect(await rehydrated.giveUp(token)).toMatchObject({ ok: false, code: "finished" });
    expect(await rehydrated.expireHuman(() => tExpire + 60_000)).toEqual({ handled: true });
    expect(saved).toHaveLength(1);
  });

  it("holds the 24h deadline regardless of late turns, and archives zero-turn abandonments at 24h", async () => {
    const t0 = 1_700_000_000_000;
    const { run, store, saved } = await startHuman(t0, "h-cap");
    const deps = (): RunDeps => ({ chat: new ScriptedClient([yes()]), jev: humanJev, callsPerSide: 45 });

    // Turn at +23h does not extend past +24h.
    const t23 = t0 + 23 * 60 * 60_000;
    expect(await run.playTurn({ text: "Is it tall?", playToken: token }, deps, () => t23)).toMatchObject({ ok: true });
    expect(await run.humanAlarm()).toBe(t0 + HUMAN_MAX_MS);
    expect(await run.expireHuman(() => t0 + HUMAN_MAX_MS - 1)).toEqual({ handled: true, again: t0 + HUMAN_MAX_MS });
    expect(await run.expireHuman(() => t0 + HUMAN_MAX_MS)).toEqual({ handled: true });
    expect(await store.get("status")).toBe("done");
    expect(saved).toHaveLength(1);
    expect(saved[0]!.result).toMatchObject({ outcome: "forfeit", forfeitBy: "guesser", reason: "abandoned", turnsUsed: 1 });

    // Zero-turn game survives past 2h and archives cleanly at +24h.
    const zero = await startHuman(t0, "h-zero");
    expect(await zero.run.expireHuman(() => t0 + 3 * 60 * 60_000)).toEqual({ handled: true, again: t0 + HUMAN_MAX_MS });
    expect(zero.saved).toHaveLength(0);
    expect(await zero.run.expireHuman(() => t0 + HUMAN_MAX_MS)).toEqual({ handled: true });
    expect(zero.saved).toHaveLength(1);
    expect(zero.saved[0]!.result).toMatchObject({ outcome: "forfeit", forfeitBy: "guesser", reason: "abandoned", turnsUsed: 0, events: [] });
    expect(zero.saved[0]!.transcript!.answerer.turns).toEqual([]);
  });

  it("no-ops when the human game already finished, reschedules during an in-flight turn, and passes AI games through", async () => {
    const t0 = 1_700_000_000_000;

    // 1. Won game: alarm is a no-op and does not re-archive.
    const won = await startHuman(t0, "h-won");
    const winDeps = (): RunDeps => ({ chat: new ScriptedClient([]), jev: humanJev, callsPerSide: 45 });
    expect(await won.run.playTurn({ text: "Eiffel Tower", playToken: token }, winDeps, () => t0 + 1000)).toMatchObject({ ok: true, result: { outcome: "won" } });
    expect(await won.run.humanAlarm()).toBeUndefined();
    expect(await won.run.expireHuman(() => t0 + HUMAN_MAX_MS)).toEqual({ handled: true });
    expect(won.saved).toHaveLength(1);
    expect(won.saved[0]!.result.outcome).toBe("won");

    // 2. Given-up game: alarm is a no-op and preserves reason "gave up".
    const gaveUp = await startHuman(t0, "h-giveup");
    expect(await gaveUp.run.giveUp(token, () => t0 + 5000)).toMatchObject({ ok: true, result: { reason: "gave up" } });
    expect(await gaveUp.run.humanAlarm()).toBeUndefined();
    expect(await gaveUp.run.expireHuman(() => t0 + HUMAN_MAX_MS)).toEqual({ handled: true });
    expect(gaveUp.saved).toHaveLength(1);
    expect(gaveUp.saved[0]!.result.reason).toBe("gave up");

    // 3. Alarm firing while a turn is in flight at +24h reschedules instead of expiring out from under the turn.
    const inFlight = await startHuman(t0, "h-busy");
    let releaseChat!: () => void;
    const slowChat: ChatClient = {
      async chat() {
        await new Promise<void>((r) => (releaseChat = r));
        return yes();
      },
    };
    const tLate = t0 + HUMAN_MAX_MS - 100;
    const turnPromise = inFlight.run.playTurn({ text: "Is it in Europe?", playToken: token }, () => ({ chat: slowChat, jev: humanJev, callsPerSide: 45 }), () => tLate);
    while (!releaseChat) await new Promise((r) => setTimeout(r, 1));
    const midAlarm = await inFlight.run.expireHuman(() => t0 + HUMAN_MAX_MS);
    expect(midAlarm.handled).toBe(true);
    expect(midAlarm.again).toBeGreaterThan(t0 + HUMAN_MAX_MS);
    expect(inFlight.saved).toHaveLength(0);
    releaseChat();
    expect(await turnPromise).toMatchObject({ ok: true });
    expect(await inFlight.run.humanAlarm()).toBe(t0 + HUMAN_MAX_MS);
    expect(await inFlight.run.expireHuman(() => midAlarm.again!)).toEqual({ handled: true });
    expect(inFlight.saved).toHaveLength(1);
    expect(inFlight.saved[0]!.result).toMatchObject({ outcome: "forfeit", reason: "abandoned", turnsUsed: 1 });

    // 4. AI game: init returns undefined and expireHuman returns { handled: false } so run() drives it.
    const aiStore = new MemoryStore();
    const aiRun = new GameRun(aiStore);
    expect(await aiRun.init(config, () => t0)).toBeUndefined();
    expect(await aiRun.expireHuman(() => t0 + HUMAN_MAX_MS)).toEqual({ handled: false });
  });
});

describe("You mode playTurn routing and verbatim text", () => {
  const token = "human-routing-token";

  async function initHuman(overrides: Partial<GameConfig>) {
    const run = new GameRun(new MemoryStore());
    await run.init({
      ...config,
      guesser: "human",
      answerer: HAIKU,
      answererAuto: true,
      mode: "human",
      playTokenHash: await hashPlayToken(token),
      ...overrides,
    });
    return run;
  }

  it("routes non-winning guess-like inputs to LlmAnswerer ('Cat' on Tiger -> Yes, 'Cat' on Penguin -> No, 'Big Ben' -> No) and never emits wrong GuessEvents", async () => {
    const wrongGuessJev: JevClient = {
      async decide() {
        return {
          answers: { is_guess: { type: "noul", noul: 0.95 }, same: { type: "noul", noul: 0.05 } },
          usage: { ...emptyUsage(), calls: 1, cost: 0.0001 },
        };
      },
    };

    // 1. "Cat" against Tiger -> Answerer says Yes
    const tigerRun = await initHuman({
      id: "h-tiger",
      title: "Tiger",
      category: "animal",
      redirects: [],
      article: "# Tiger\n\nThe tiger is a large cat species [L3].\n",
    });
    const tigerChat = new ScriptedClient([reply("Yes\nA tiger is a big cat [L3].")]);
    const tigerTurn = await tigerRun.playTurn(
      { text: "Cat", playToken: token },
      () => ({ chat: tigerChat, jev: wrongGuessJev, callsPerSide: 45 }),
    );
    expect(tigerTurn).toMatchObject({ ok: true, event: { type: "question", turn: 1, question: "Cat", answer: "yes", reason: "" } });
    expect(tigerChat.requests).toHaveLength(1);

    // 2. "Cat" against Penguin -> Answerer says No
    const penguinRun = await initHuman({
      id: "h-penguin",
      title: "Penguin",
      category: "animal",
      redirects: [],
      article: "# Penguin\n\nPenguins are flightless aquatic birds [L3].\n",
    });
    const penguinChat = new ScriptedClient([reply("No\nPenguins are birds, not cats [L3].")]);
    const penguinTurn = await penguinRun.playTurn(
      { text: "Cat", playToken: token },
      () => ({ chat: penguinChat, jev: wrongGuessJev, callsPerSide: 45 }),
    );
    expect(penguinTurn).toMatchObject({ ok: true, event: { type: "question", turn: 1, question: "Cat", answer: "no", reason: "" } });
    expect(penguinChat.requests).toHaveLength(1);

    // 3. "Big Ben" against Eiffel Tower -> Answerer says No (never a wrong GuessEvent), then exact win "Eiffel Tower" skips Answerer
    const eiffelRun = await initHuman({ id: "h-eiffel" });
    const eiffelChat = new ScriptedClient([no()]);
    const bigBen = await eiffelRun.playTurn(
      { text: "Big Ben", playToken: token },
      () => ({ chat: eiffelChat, jev: wrongGuessJev, callsPerSide: 45 }),
    );
    expect(bigBen).toMatchObject({ ok: true, event: { type: "question", turn: 1, question: "Big Ben", answer: "no" } });
    expect(eiffelChat.requests).toHaveLength(1);

    const win = await eiffelRun.playTurn(
      { text: "Eiffel Tower", playToken: token },
      () => ({ chat: eiffelChat, jev: wrongGuessJev, callsPerSide: 45 }),
    );
    expect(eiffelChat.requests).toHaveLength(1);
    expect(win).toMatchObject({
      ok: true,
      event: { type: "guess", turn: 2, guess: "Eiffel Tower", correct: true, method: "alias" },
      result: { outcome: "won", turnsUsed: 2 },
    });
  });

  it("keeps exact verbatim input on winning guesses, routes Turn 1 'Alexander' to Answerer and wins on Turn 13, and never wins on relational 'Is it in Paris?'", async () => {
    // 1. Wrapped exact win preserves verbatim player text without calling Answerer
    const alexExact = await initHuman({
      id: "h-alex-exact",
      title: "Alexander the Great",
      category: "person",
      redirects: ["Alexander III of Macedon"],
      article: "# Alexander the Great\n\nKing of ancient Macedon.\n",
    });
    const unusedChat = new ScriptedClient([]);
    const exactWin = await alexExact.playTurn(
      { text: "Is it Alexander the Great?", playToken: token },
      () => ({ chat: unusedChat, jev, callsPerSide: 45 }),
    );
    expect(unusedChat.requests).toHaveLength(0);
    expect(exactWin).toMatchObject({
      ok: true,
      event: { type: "guess", turn: 1, guess: "Is it Alexander the Great?", correct: true, method: "alias" },
      result: { outcome: "won", turnsUsed: 1 },
    });

    // 2. Turn 1 "Alexander" routes to Answerer (never wrong GuessEvent), Turn 13 "Alexander" wins via Jev without calling Answerer
    const alexRun = await initHuman({
      id: "h-alex-partial",
      title: "Alexander the Great",
      category: "person",
      redirects: ["Alexander III of Macedon"],
      themes: ["ancient Greece / Macedon", "king / military conqueror"],
      article: "# Alexander the Great\n\nKing of ancient Macedon.\n",
    });
    const alexChat = new ScriptedClient(Array.from({ length: 12 }, () => yes()));
    const alexJev: JevClient = {
      async decide(state: any) {
        const isGuess = state.candidate_guess === "Alexander";
        return {
          answers: {
            is_guess: { type: "noul", noul: isGuess ? 0.96 : 0.05 },
            same: { type: "noul", noul: isGuess && state.history.length >= 12 ? 0.92 : 0.35 },
          },
          usage: { ...emptyUsage(), calls: 1, cost: 0.0001 },
        };
      },
    };
    const deps = (): RunDeps => ({ chat: alexChat, jev: alexJev, callsPerSide: 45 });

    const t1 = await alexRun.playTurn({ text: "Alexander", playToken: token }, deps);
    expect(t1).toMatchObject({ ok: true, event: { type: "question", turn: 1, question: "Alexander", answer: "yes" } });
    for (let i = 2; i <= 12; i++) {
      expect(await alexRun.playTurn({ text: `Question ${i}?`, playToken: token }, deps)).toMatchObject({ ok: true, event: { type: "question", turn: i } });
    }
    expect(alexChat.requests).toHaveLength(12);

    const t13 = await alexRun.playTurn({ text: "Alexander", playToken: token }, deps);
    expect(alexChat.requests).toHaveLength(12);
    expect(t13).toMatchObject({
      ok: true,
      event: { type: "guess", turn: 13, guess: "Alexander", correct: true, method: "jev" },
      result: { outcome: "won", turnsUsed: 13 },
    });

    // 3. Relational question "Is it in Paris?" when target IS Paris routes to Answerer and never wins
    const parisRun = await initHuman({
      id: "h-paris-rel",
      title: "Paris",
      category: "place",
      redirects: [],
      article: "# Paris\n\nCapital of France.\n",
    });
    const parisChat = new ScriptedClient([yes()]);
    const parisJev: JevClient = {
      async decide() {
        return {
          answers: { is_guess: { type: "noul", noul: 0.04 }, same: { type: "noul", noul: 0.96 } },
          usage: { ...emptyUsage(), calls: 1, cost: 0.0001 },
        };
      },
    };
    const parisTurn = await parisRun.playTurn(
      { text: "Is it in Paris?", playToken: token },
      () => ({ chat: parisChat, jev: parisJev, callsPerSide: 45 }),
    );
    expect(parisChat.requests).toHaveLength(1);
    expect(parisTurn).toMatchObject({ ok: true, event: { type: "question", turn: 1, question: "Is it in Paris?", answer: "yes" } });
    expect("result" in parisTurn ? parisTurn.result : undefined).toBeUndefined();
  });
});

describe("GameRun debugSnapshot and start logging", () => {
  it("returns null for an unknown game", async () => {
    expect(await new GameRun(new MemoryStore()).debugSnapshot()).toBeNull();
  });

  it("snapshots a live AI game through pending, mid-run, and paused states and logs game started without title", async () => {
    const t0 = Date.UTC(2026, 11, 5, 11, 0, 0);
    const store = new MemoryStore();
    const run = new GameRun(store, undefined, "v-test");
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await run.init(config, () => t0);
      expect(logs).toHaveBeenCalledWith("game started", {
        game: config.id,
        mode: "ai",
        category: config.category,
        guesser: config.guesser,
        answerer: config.answerer,
      });
      expect(JSON.stringify(logs.mock.calls)).not.toContain(config.title);
    } finally {
      logs.mockRestore();
    }

    // 1. Pending (before alarm runs)
    const pending = await run.debugSnapshot(() => t0 + 1000);
    expect(pending).toMatchObject({
      live: true,
      status: "pending",
      startedAt: new Date(t0).toISOString(),
      game: {
        id: config.id,
        target_title: "Eiffel Tower",
        category: "place",
        guesser: config.guesser,
        answerer: config.answerer,
        outcome: null,
        finished_at: null,
        turns_used: 0,
        cost_usd: 0,
        app_version: "v-test",
      },
      result: { outcome: null, turnsUsed: 0, events: [] },
    });
    expect(pending!.transcript?.answerer.system).toContain("Eiffel Tower");

    // 2. Running mid-game (paused on a gate right before turn 2)
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const script = [ask("Is it in Europe?"), yes()];
    let calls = 0;
    const chat: ChatClient = {
      async chat(): Promise<ChatResponse> {
        if (calls++ === 2) {
          await gate;
          throw new UnavailableError([{ status: "503", body: "overloaded" }]);
        }
        return script.shift()!;
      },
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const playing = driveRun(run, () => ({ chat, jev, callsPerSide: 45 }), () => t0 + 5000);
    while (calls < 3) await new Promise((r) => setTimeout(r, 1));

    const running = await run.debugSnapshot(() => t0 + 10_000);
    expect(running).toMatchObject({
      live: true,
      status: "running",
      game: {
        id: config.id,
        target_title: "Eiffel Tower",
        outcome: null,
        finished_at: null,
        turns_used: 1,
      },
      result: { outcome: null, turnsUsed: 1 },
    });
    expect(running!.game.cost_usd).toBeGreaterThan(0);
    expect(running!.result.events).toHaveLength(1);
    expect(running!.result.events[0]).toMatchObject({ type: "question", turn: 1, question: "Is it in Europe?", answer: "yes" });
    expect(running!.transcript?.guesser.length).toBeGreaterThan(1);
    expect(running!.transcript?.answerer.turns).toHaveLength(1);
    expect(running!.transcript?.answerer.turns[0]).toMatchObject({ turn: 1, question: "Is it in Europe?", answer: "yes" });

    // 3. Paused on UnavailableError (survives a cold DO restart)
    release();
    await playing;
    errors.mockRestore();

    const rehydrated = new GameRun(store, undefined, "v-test");
    const paused = await rehydrated.debugSnapshot(() => t0 + 20_000);
    expect(paused).toMatchObject({
      live: true,
      status: "paused",
      game: { id: config.id, outcome: null, finished_at: null, turns_used: 1 },
      result: { outcome: null, reason: "model_unavailable", turnsUsed: 1 },
    });
    expect(paused!.game.cost_usd).toBeGreaterThan(0);
    expect(paused!.transcript?.guesser.length).toBeGreaterThan(1);
    expect(paused!.transcript?.answerer.turns).toHaveLength(1);
  });

  it("snapshots a live human game with full secret, reasoning, and transcript while keeping public SSE redacted", async () => {
    const t0 = Date.UTC(2026, 11, 5, 11, 0, 0);
    const token = "human-debug-token";
    const playTokenHash = await hashPlayToken(token);
    const store = new MemoryStore();
    const run = new GameRun(store, undefined, "v-human");
    const humanConfig: GameConfig = {
      ...config,
      id: "h-dbg",
      guesser: "human",
      answerer: "anthropic/claude-haiku-5.5",
      answererAuto: true,
      mode: "human",
      playTokenHash,
    };

    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await run.init(humanConfig, () => t0);
      expect(logs).toHaveBeenCalledWith("game started", {
        game: "h-dbg",
        mode: "human",
        category: "place",
        guesser: "human",
        answerer: "anthropic/claude-haiku-5.5",
      });
      expect(JSON.stringify(logs.mock.calls)).not.toContain("Eiffel Tower");
    } finally {
      logs.mockRestore();
    }

    const humanJev: JevClient = {
      async decide() {
        return { answers: { is_guess: { type: "noul" as const, noul: 0.05 } }, usage: { ...emptyUsage(), calls: 1, cost: 0.0001 } };
      },
    };
    const turn = await run.playTurn(
      { text: "Is it in Europe?", playToken: token },
      () => ({ chat: new ScriptedClient([yes()]), jev: humanJev, callsPerSide: 45 }),
      () => t0 + 5000,
    );
    expect(turn).toMatchObject({ ok: true, event: { type: "question", turn: 1, answer: "yes", reason: "" } });

    // Debug snapshot sees full secret, unsanitized reason, usage, and answerer transcript.
    const snap = await new GameRun(store, undefined, "v-human").debugSnapshot(() => t0 + 10_000);
    expect(snap).toMatchObject({
      live: true,
      status: "human",
      startedAt: new Date(t0).toISOString(),
      game: {
        id: "h-dbg",
        target_title: "Eiffel Tower",
        guesser: "human",
        answerer: "anthropic/claude-haiku-5.5",
        outcome: null,
        finished_at: null,
        turns_used: 1,
        app_version: "v-human",
      },
      result: { outcome: null, turnsUsed: 1 },
    });
    expect(snap!.game.cost_usd).toBeGreaterThan(0);
    expect(snap!.result.events[0]).toMatchObject({ type: "question", reason: "It's in Paris [L3]." });
    expect(snap!.transcript?.answerer.system).toContain("Eiffel Tower");
    expect(snap!.transcript?.answerer.turns).toHaveLength(1);
    expect(snap!.transcript?.answerer.turns[0]).toMatchObject({ turn: 1, question: "Is it in Europe?", answer: "yes" });

    // Public SSE stream remains completely redacted (no secret title, no reasoning).
    const res = (await run.stream(-1))!;
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    const chunk = new TextDecoder().decode(value);
    await reader.cancel();
    expect(chunk).not.toContain("Eiffel Tower");
    expect(chunk).not.toContain("It's in Paris");
  });
});

describe("bench runner & gameId", () => {
  it("keeps bare gameId unchanged and produces distinct non-colliding IDs with effort", () => {
    expect(gameId("openai/gpt-5.6-sol", "paris", 1)).toBe("openai-gpt-5.6-sol__paris__t1");
    expect(gameId("openai/gpt-5.6-sol", "paris", 1, undefined)).toBe("openai-gpt-5.6-sol__paris__t1");
    expect(gameId("openai/gpt-5.6-sol", "paris", 1, "low")).toBe("openai-gpt-5.6-sol--low__paris__t1");
    expect(gameId("openai/gpt-5.6-sol", "paris", 1, "high")).toBe("openai-gpt-5.6-sol--high__paris__t1");
    expect(gameId("openai/gpt-5.6-sol", "paris", 1, "low")).not.toBe(gameId("openai/gpt-5.6-sol", "paris", 1, "high"));
  });

  it("plays and records the overridden answerer when runJobs gets one", async () => {
    const target: StoredTarget = { id: "eiffel-tower", title: "Eiffel Tower", category: "place", revid: 1, redirects: [], private: false };
    const script = [ask("Is it in Europe?"), yes(), guess("Eiffel Tower")];
    const models: string[] = [];
    const chat: ChatClient = {
      async chat(req: ChatRequest): Promise<ChatResponse> {
        models.push(req.model);
        return script.shift()!;
      },
    };
    const saved: unknown[] = [];
    const { results } = await runJobs({
      run: "alt",
      jobs: [{ target, guesser: "openai/gpt-5.6-sol", trial: 1 }],
      budget: 10,
      concurrency: 1,
      chat,
      jev,
      answerer: "anthropic/claude-haiku-5.5",
      log: () => {},
      loadArticle: () => "# Eiffel Tower\n\nA wrought-iron tower in Paris.\n",
      resultPath: (_t, run, id) => join(tmpdir(), "tq-never-written", run, `${id}.json`),
      writeJson: (_f, data) => saved.push(data),
    });
    expect(models).toEqual(["openai/gpt-5.6-sol", "anthropic/claude-haiku-5.5", "openai/gpt-5.6-sol"]);
    expect(results[0]).toMatchObject({ answerer: "anthropic/claude-haiku-5.5", outcome: "won" });
    expect(saved).toHaveLength(1);
  });

  it("passes effort to LlmGuesser, persists guesserEffort on GameResult, and isolates disk files per effort", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tq-bench-runner-"));
    try {
      const target: StoredTarget = {
        id: "eiffel-tower",
        title: "Eiffel Tower",
        category: "place",
        revid: 1,
        redirects: ["Tour Eiffel"],
        private: false,
      };
      const pathOf = (_t: StoredTarget, run: string, id: string) => join(dir, run, `${id}.json`);
      const article = "# Eiffel Tower\n\nA wrought-iron tower in Paris.\n";

      const seenRequests: Array<{ model: string; reasoningEffort: ChatRequest["reasoningEffort"] }> = [];
      const script = [
        ask("Is it in Europe?"),
        yes(),
        guess("Eiffel Tower"),
        ask("Is it in France?"),
        yes(),
        guess("Eiffel Tower"),
        guess("Eiffel Tower"),
      ];
      const chat: ChatClient = {
        async chat(req: ChatRequest): Promise<ChatResponse> {
          seenRequests.push({ model: req.model, reasoningEffort: req.reasoningEffort });
          return script.shift()!;
        },
      };

      const jobs: Job[] = [
        { target, guesser: "openai/gpt-5.6-sol", effort: "low", trial: 1 },
        { target, guesser: "openai/gpt-5.6-sol", effort: "high", trial: 1 },
        { target, guesser: "openai/gpt-5.6-sol", trial: 1 },
      ];

      const { results } = await runJobs({
        run: "test-run",
        jobs,
        budget: 10,
        concurrency: 1,
        chat,
        jev,
        log: () => {},
        loadArticle: () => article,
        resultPath: pathOf,
      });

      expect(results).toHaveLength(3);
      // Guesser calls carry reasoningEffort; answerer uses its own configured effort (never guesser's); bare job omits it.
      expect(seenRequests).toEqual([
        { model: "openai/gpt-5.6-sol", reasoningEffort: "low" },
        { model: "anthropic/claude-opus-5.5", reasoningEffort: "low" },
        { model: "openai/gpt-5.6-sol", reasoningEffort: "low" },
        { model: "openai/gpt-5.6-sol", reasoningEffort: "high" },
        { model: "anthropic/claude-opus-5.5", reasoningEffort: "low" },
        { model: "openai/gpt-5.6-sol", reasoningEffort: "high" },
        { model: "openai/gpt-5.6-sol", reasoningEffort: undefined },
      ]);

      // Saved files are distinct and persist guesserEffort only when set.
      const lowFile = pathOf(target, "test-run", gameId("openai/gpt-5.6-sol", target.id, 1, "low"));
      const highFile = pathOf(target, "test-run", gameId("openai/gpt-5.6-sol", target.id, 1, "high"));
      const bareFile = pathOf(target, "test-run", gameId("openai/gpt-5.6-sol", target.id, 1));
      expect(existsSync(lowFile)).toBe(true);
      expect(existsSync(highFile)).toBe(true);
      expect(existsSync(bareFile)).toBe(true);

      const lowSaved = JSON.parse(readFileSync(lowFile, "utf8")) as GameResult;
      const highSaved = JSON.parse(readFileSync(highFile, "utf8")) as GameResult;
      const bareSaved = JSON.parse(readFileSync(bareFile, "utf8")) as GameResult;
      expect(lowSaved).toMatchObject({ guesser: "openai/gpt-5.6-sol", guesserEffort: "low", outcome: "won", turnsUsed: 2 });
      expect(highSaved).toMatchObject({ guesser: "openai/gpt-5.6-sol", guesserEffort: "high", outcome: "won", turnsUsed: 2 });
      expect(bareSaved).toMatchObject({ guesser: "openai/gpt-5.6-sol", outcome: "won", turnsUsed: 1 });
      expect("guesserEffort" in bareSaved).toBe(false);

      // pendingJobs skips completed efforts but schedules a new effort for the same model/target/trial.
      const remaining = pendingJobs(
        "test-run",
        [...jobs, { target, guesser: "openai/gpt-5.6-sol", effort: "xhigh", trial: 1 }],
        pathOf,
      );
      expect(remaining).toEqual([{ target, guesser: "openai/gpt-5.6-sol", effort: "xhigh", trial: 1 }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("post-game strategy coaching", () => {
  const RECAP_TEXT = "Europe first narrowed it down right away.";
  const COACHING_TEXT =
    "Asking about Europe on turn 1 got you into the right region fast.\n\nHolding off on naming a landmark until narrowing the country saves a turn or two.";
  const humanEvents: GameEvent[] = [
    {
      type: "question",
      turn: 1,
      question: "Is it in Europe?",
      answer: "yes",
      reason: "Paris is in Europe [L1].",
      rejectedReplies: [],
      commands: [],
      cited: [1],
      citedUnseen: [],
    },
    { type: "guess", turn: 2, guess: "Big Ben", correct: false, method: "alias" },
    { type: "guess", turn: 3, guess: "Eiffel Tower", correct: true, method: "alias" },
  ];

  const comparisonConfig = (overrides: Partial<GameConfig> = {}): GameConfig => ({
    ...config,
    id: "cmp-1",
    guesserAuto: true,
    answererAuto: true,
    sourceGame: { id: "human-1", outcome: "won", turnsUsed: 3 },
    sourceEvents: humanEvents,
    ...overrides,
  });

  it("runs recap and coaching in parallel, emits pending/final events, archives usage/cost, and hides sourceEvents", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseBoth!: () => void;
    const bothStarted = new Promise<void>((r) => (releaseBoth = r));
    const startedKinds = new Set<string>();
    const script = [ask("Is it in Europe?"), yes(), guess("Eiffel Tower")];
    const postModels: Record<string, string> = {};

    const chat: ChatClient = {
      async chat(req) {
        const sys = req.messages[0]?.content;
        if (sys === RECAP_SYSTEM || sys === COACHING_SYSTEM) {
          const kind = sys === RECAP_SYSTEM ? "recap" : "coaching";
          postModels[kind] = req.model;
          startedKinds.add(kind);
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          if (startedKinds.size === 2) releaseBoth();
          await bothStarted;
          inFlight--;
          return kind === "recap" ? reply(RECAP_TEXT, undefined, 0.003) : reply(COACHING_TEXT, undefined, 0.005);
        }
        return script.shift()!;
      },
    };

    const caps = new Caps();
    const saved: GameResult[] = [];
    const store = new MemoryStore();
    const run = new GameRun(store, { save: async (_c, r) => void saved.push(r) });
    const cfg = comparisonConfig();
    await run.init(cfg);
    await driveRun(run, () => ({ chat, jev, budget: caps, callsPerSide: 45, recap: true }));

    // Both calls ran concurrently, using the finishing guesser model.
    expect(maxInFlight).toBe(2);
    expect(postModels).toEqual({ recap: cfg.guesser, coaching: cfg.guesser });

    const events = (await readSse((await run.stream(-1))!)).map((m) => m.event);
    expect(events[0]).toMatchObject({ type: "start", sourceGame: cfg.sourceGame });
    expect(events[0]).not.toHaveProperty("sourceEvents");
    expect(events.at(-2)).toMatchObject({ type: "result", recap: "pending", coaching: "pending", result: { outcome: "won" } });
    expect(events.at(-1)).toEqual({ type: "recap", text: RECAP_TEXT, coaching: COACHING_TEXT });

    const result = (await run.result())!;
    expect(result.recap).toBe(RECAP_TEXT);
    expect(result.coaching).toBe(COACHING_TEXT);
    expect(result).not.toHaveProperty("sourceEvents");
    expect(result.usage.recap).toMatchObject({ calls: 1, cost: 0.003 });
    expect(result.usage.coaching).toMatchObject({ calls: 1, cost: 0.005 });
    expect(saved).toEqual([result]);

    const expectedCost = result.usage.guesser.cost + result.usage.answerer.cost + result.usage.judge.cost + 0.003 + 0.005;
    expect(gameRow(cfg, result, "v").cost_usd).toBeCloseTo(expectedCost, 6);
    const dbg = await run.debugSnapshot();
    expect(dbg?.game.cost_usd).toBeCloseTo(expectedCost, 6);
    // Recap + coaching cost is billed to the daily budget under the finishing guesser model.
    expect(caps.snapshot().spentByModel?.[cfg.guesser]).toBeCloseTo(result.usage.guesser.cost + 0.003 + 0.005, 6);
  });

  it("isolates failures: coaching failure preserves recap, and recap failure preserves coaching", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // 1. Coaching times out while recap succeeds.
      const s1 = [ask("Is it in Europe?"), yes(), guess("Eiffel Tower")];
      const chat1: ChatClient = {
        async chat(req) {
          const sys = req.messages[0]?.content;
          if (sys === RECAP_SYSTEM) return reply(RECAP_TEXT, undefined, 0.003);
          if (sys === COACHING_SYSTEM) return new Promise(() => {});
          return s1.shift()!;
        },
      };
      const saved1: GameResult[] = [];
      const run1 = new GameRun(new MemoryStore(), { save: async (_c, r) => void saved1.push(r) });
      await run1.init(comparisonConfig({ id: "cmp-coach-timeout" }));
      await driveRun(run1, () => ({ chat: chat1, jev, callsPerSide: 45, recap: true, coachingTimeoutMs: 20 }));

      const events1 = (await readSse((await run1.stream(-1))!)).map((m) => m.event);
      expect(events1.at(-1)).toEqual({ type: "recap", text: RECAP_TEXT });
      expect(saved1).toHaveLength(1);
      expect(saved1[0]!.recap).toBe(RECAP_TEXT);
      expect(saved1[0]!.coaching).toBeUndefined();

      // 2. Recap fails while coaching succeeds.
      const s2 = [ask("Is it in Europe?"), yes(), guess("Eiffel Tower")];
      const chat2: ChatClient = {
        async chat(req) {
          const sys = req.messages[0]?.content;
          if (sys === RECAP_SYSTEM) throw new Error("502 recap down");
          if (sys === COACHING_SYSTEM) return reply(COACHING_TEXT, undefined, 0.004);
          return s2.shift()!;
        },
      };
      const saved2: GameResult[] = [];
      const run2 = new GameRun(new MemoryStore(), { save: async (_c, r) => void saved2.push(r) });
      await run2.init(comparisonConfig({ id: "cmp-recap-fail" }));
      await driveRun(run2, () => ({ chat: chat2, jev, callsPerSide: 45, recap: true }));

      const events2 = (await readSse((await run2.stream(-1))!)).map((m) => m.event);
      expect(events2.at(-1)).toEqual({ type: "recap", coaching: COACHING_TEXT });
      expect(saved2).toHaveLength(1);
      expect(saved2[0]!.recap).toBeUndefined();
      expect(saved2[0]!.coaching).toBe(COACHING_TEXT);
      expect(saved2[0]!.usage.coaching).toMatchObject({ calls: 1, cost: 0.004 });
    } finally {
      warn.mockRestore();
    }
  });

  it("skips coaching for a 0-turn human give-up while still running normal recap", async () => {
    const seenSystems: unknown[] = [];
    const script = [ask("Is it in Europe?"), yes(), guess("Eiffel Tower")];
    const chat: ChatClient = {
      async chat(req) {
        const sys = req.messages[0]?.content;
        if (sys === RECAP_SYSTEM || sys === COACHING_SYSTEM) {
          seenSystems.push(sys);
          return reply(RECAP_TEXT, undefined, 0.003);
        }
        return script.shift()!;
      },
    };
    const saved: GameResult[] = [];
    const run = new GameRun(new MemoryStore(), { save: async (_c, r) => void saved.push(r) });
    await run.init(
      comparisonConfig({
        id: "cmp-zero-turns",
        sourceGame: { id: "human-0", outcome: "forfeit", turnsUsed: 0, reason: "gave up" },
        sourceEvents: [],
      }),
    );
    await driveRun(run, () => ({ chat, jev, callsPerSide: 45, recap: true }));

    expect(seenSystems).toEqual([RECAP_SYSTEM]);
    const events = (await readSse((await run.stream(-1))!)).map((m) => m.event);
    expect(events.at(-2)).toMatchObject({ type: "result", recap: "pending" });
    expect(events.at(-2)).not.toHaveProperty("coaching");
    expect(events.at(-1)).toEqual({ type: "recap", text: RECAP_TEXT });
    expect(saved[0]!.recap).toBe(RECAP_TEXT);
    expect(saved[0]!.coaching).toBeUndefined();
  });
});

describe("live AI ask_question short-circuit", () => {
  it("wins immediately on an alias-matching ask_question ('Is it a penguin?'), aligns debugTranscript, bills Jev, and writes clean recap/coaching", async () => {
    const penguinConfig: GameConfig = {
      ...config,
      id: "ai-penguin-sc",
      title: "Penguin",
      category: "animal",
      redirects: ["Penguins"],
      article: "# Penguin\n\nPenguins are a group of aquatic flightless birds.\n",
      sourceGame: { id: "human-penguin", outcome: "won", turnsUsed: 4 },
      sourceEvents: [
        { type: "question", turn: 1, question: "Is it a bird?", answer: "yes", reason: "", rejectedReplies: [], commands: [], cited: [], citedUnseen: [] },
        { type: "guess", turn: 2, guess: "Is it a penguin?", correct: true, method: "alias" },
      ],
    };

    const askWithReasoning = (q: string, reasoning: string) => {
      const r = ask(q);
      return { ...r, message: { ...r.message, reasoning } };
    };
    const script = [
      askWithReasoning("Is it a bird?", "Check broad animal class"),
      yes(),
      askWithReasoning("Is it a penguin?", "Must be penguin"),
    ];
    let recapPrompt = "";
    let coachingPrompt = "";
    let answererCalls = 0;
    const chat: ChatClient = {
      async chat(req) {
        const sys = req.messages[0]?.content;
        if (sys === RECAP_SYSTEM) {
          recapPrompt = String(req.messages[1]?.content ?? "");
          return reply("Starting with birds led straight to penguin.", undefined, 0.002);
        }
        if (sys === COACHING_SYSTEM) {
          coachingPrompt = String(req.messages[1]?.content ?? "");
          return reply("You both spotted bird right away and landed on penguin quickly.", undefined, 0.002);
        }
        if (!req.tools?.some((t) => t.function.name === "ask_question")) answererCalls++;
        return script.shift()!;
      },
    };

    const jevCalls: Array<Record<string, unknown>> = [];
    const countingJev: JevClient = {
      async decide(state, questions) {
        jevCalls.push(structuredClone(state) as Record<string, unknown>);
        const answers = Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "noul" as const, noul: 0.05 }]));
        return { answers, usage: { ...emptyUsage(), calls: 1, promptTokens: 40, completionTokens: 2, cost: 0.0001 } };
      },
    };

    let savedTranscript: Transcript | undefined;
    const store = new MemoryStore();
    const run = new GameRun(store, {
      async save(_c, _r, t) {
        savedTranscript = t;
      },
    });
    const caps = new Caps();
    await run.init(penguinConfig);
    await driveRun(run, () => ({ chat, jev: countingJev, budget: caps, callsPerSide: 45, recap: true }));

    const result = (await run.result())!;
    expect(result.outcome).toBe("won");
    expect(result.turnsUsed).toBe(2);
    expect(answererCalls).toBe(1);
    expect(jevCalls).toHaveLength(1);
    expect(result.usage.judge).toMatchObject({ calls: 1, cost: 0.0001 });
    expect(result.events).toHaveLength(2);
    expect(result.events[0]).toMatchObject({ type: "question", turn: 1, question: "Is it a bird?", answer: "yes" });
    expect(result.events[1]).toEqual({
      type: "guess",
      turn: 2,
      guess: "a penguin",
      correct: true,
      method: "alias",
      guesserReasoning: "Must be penguin",
    });

    // Clean SSE stream with no duplicate thinking:answerer bubbles.
    const sseEvents = (await readSse((await run.stream(-1))!)).map((m) => m.event);
    expect(sseEvents.map((e) => (e.type === "thinking" ? `thinking:${e.side}:${e.turn}` : e.type))).toEqual([
      "start",
      "thinking:guesser:1",
      "thinking:answerer:1",
      "question",
      "thinking:guesser:2",
      "thinking:answerer:2",
      "guess",
      "result",
      "recap",
    ]);

    // Answerer transcript stays 1-to-1 aligned with question events.
    expect(savedTranscript).toBeDefined();
    const dbg = debugTranscript(savedTranscript!, result);
    expect(dbg.answerer.turns).toHaveLength(1);
    expect(dbg.answerer.turns[0]).toMatchObject({ turn: 1, question: "Is it a bird?", answer: "yes" });

    // Recap and coaching see the shorter turn count and clean normalized guess without double-wrapping.
    expect(recapPrompt).toContain("2. You guessed: a penguin. Correct.");
    expect(recapPrompt).toContain("You got it in 2.");
    expect(recapPrompt).not.toContain("Is it a penguin");
    expect(coachingPrompt).toContain("AI's game: Won in 2 turns.");
    expect(coachingPrompt).toContain("2. Guessed: a penguin. Correct.");
    expect(coachingPrompt).not.toContain("Is it Is it");
  });

  it("wins on context-disambiguated shorthand via Jev and records judge usage + budget", async () => {
    const alexConfig: GameConfig = {
      ...config,
      id: "ai-alex-sc",
      title: "Alexander the Great",
      category: "person",
      redirects: [],
      themes: ["ancient Greece / Macedon", "king / military conqueror"],
      article: "# Alexander the Great\n\nAlexander III of Macedon was a king of the ancient Greek kingdom of Macedon.\n",
    };

    const chat = new ScriptedClient([ask("Was it an ancient Macedonian conqueror?"), yes(), ask("Is it Alexander?")]);
    const jevStates: Array<Record<string, unknown>> = [];
    const alexJev: JevClient = {
      async decide(state) {
        const s = state as Record<string, unknown>;
        jevStates.push(structuredClone(s));
        const input = String(s.player_input ?? "");
        const history = Array.isArray(s.history) ? s.history : [];
        const isWin = input === "Is it Alexander?" && history.length === 1;
        return {
          answers: {
            is_guess: { type: "noul", noul: isWin ? 0.96 : 0.04 },
            same: { type: "noul", noul: isWin ? 0.93 : 0.02 },
          },
          usage: { ...emptyUsage(), calls: 1, promptTokens: 60, completionTokens: 2, cost: 0.0001 },
        };
      },
    };

    let savedTranscript: Transcript | undefined;
    const caps = new Caps();
    const run = new GameRun(new MemoryStore(), {
      async save(_c, _r, t) {
        savedTranscript = t;
      },
    });
    await run.init(alexConfig);
    await driveRun(run, () => ({ chat, jev: alexJev, budget: caps, callsPerSide: 45 }));

    const result = (await run.result())!;
    expect(result.outcome).toBe("won");
    expect(result.turnsUsed).toBe(2);
    expect(chat.requests).toHaveLength(3); // G1, A1, G2 (no A2)
    expect(result.usage.judge).toMatchObject({ calls: 2, cost: 0.0002 });
    expect(result.events[1]).toEqual({
      type: "guess",
      turn: 2,
      guess: "Alexander",
      correct: true,
      method: "jev",
      probability: 0.93,
      guesserReasoning: undefined,
    });
    expect(jevStates).toHaveLength(2);
    expect(jevStates[1]).toMatchObject({
      player_input: "Is it Alexander?",
      candidate_guess: "Alexander",
      themes: ["ancient Greece / Macedon", "king / military conqueror"],
      history: [{ turn: 1, question: "Was it an ancient Macedonian conqueror?", answer: "Yes" }],
    });
    expect(debugTranscript(savedTranscript!, result).answerer.turns).toHaveLength(1);
    expect(caps.snapshot().spent).toBeCloseTo(0.0032, 6);
  });

  it("does not short-circuit relational 'Is it in Paris?' for target Paris and routes it to LlmAnswerer", async () => {
    const parisConfig: GameConfig = {
      ...config,
      id: "ai-paris-rel",
      title: "Paris",
      category: "place",
      redirects: [],
      article: "# Paris\n\nParis is the capital and largest city of France.\n",
    };

    const chat = new ScriptedClient([ask("Is it in Paris?"), yes(), ask("Is it Paris?")]);
    const parisJev: JevClient = {
      async decide() {
        return {
          answers: {
            is_guess: { type: "noul", noul: 0.04 },
            same: { type: "noul", noul: 0.95 },
          },
          usage: { ...emptyUsage(), calls: 1, cost: 0.0001 },
        };
      },
    };

    let savedTranscript: Transcript | undefined;
    const run = new GameRun(new MemoryStore(), {
      async save(_c, _r, t) {
        savedTranscript = t;
      },
    });
    await run.init(parisConfig);
    await driveRun(run, () => ({ chat, jev: parisJev, callsPerSide: 45 }));

    const result = (await run.result())!;
    expect(result.outcome).toBe("won");
    expect(result.turnsUsed).toBe(2);
    expect(chat.requests).toHaveLength(3); // G1, A1 ("Is it in Paris?"), G2 ("Is it Paris?" -> alias win)
    expect(result.events[0]).toMatchObject({ type: "question", turn: 1, question: "Is it in Paris?", answer: "yes" });
    expect(result.events[1]).toMatchObject({ type: "guess", turn: 2, guess: "Paris", correct: true, method: "alias" });
    expect(debugTranscript(savedTranscript!, result).answerer.turns).toEqual([
      expect.objectContaining({ turn: 1, question: "Is it in Paris?", answer: "yes" }),
    ]);
  });
});

describe("multi-alarm DO stepping", () => {
  it("completes a 20-turn game with bash tool calls, Jev checkQuestionWin, recap & coaching well under 50 subrequests per alarm, preserving SSE continuity and releaseGame timing", async () => {
    const RECAP_TEXT = "Narrowed down by geography and landmarks, ran out of turns just shy of the tower.";
    const COACHING_TEXT = "Your region split on turn 1 was sharp; save specific landmark guesses for the last few turns.";
    const stepConfig: GameConfig = {
      ...config,
      id: "step-20",
      guesserAuto: true,
      answererAuto: true,
      sourceGame: { id: "human-20", outcome: "lost", turnsUsed: 20 },
      sourceEvents: [
        {
          type: "question",
          turn: 1,
          question: "Is it in Europe?",
          answer: "yes",
          reason: "Paris is in Europe [L3].",
          rejectedReplies: [],
          commands: [],
          cited: [3],
          citedUnseen: [],
        },
      ],
    };

    // Script 20 questions, where every answerer turn runs a bash tool call before answering.
    const script: ChatResponse[] = [];
    for (let i = 1; i <= 20; i++) {
      script.push(ask(`Is it question ${i}?`));
      script.push(reply(null, [toolCall("bash", { command: "cat -n /article.md" })]));
      script.push(yes());
    }

    let subrequestsThisAlarm = 0;
    const subrequestsPerAlarm: number[] = [];
    const releasedOnAlarm: number[] = [];
    let alarmIndex = 0;

    const chat: ChatClient = {
      async chat(req) {
        subrequestsThisAlarm++;
        const sys = req.messages[0]?.content;
        if (sys === RECAP_SYSTEM) return reply(RECAP_TEXT, undefined, 0.002);
        if (sys === COACHING_SYSTEM) return reply(COACHING_TEXT, undefined, 0.003);
        const next = script.shift();
        if (!next) throw new Error("script exhausted");
        return next;
      },
    };
    const countingJev: JevClient = {
      async decide(_s, questions) {
        subrequestsThisAlarm++;
        const answers = Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "noul" as const, noul: 0.02 }]));
        return { answers, usage: { ...emptyUsage(), calls: 1, cost: 0.0001 } };
      },
    };
    const caps = new Caps();
    const budget = {
      budgetLeft: () => (subrequestsThisAlarm++, caps.budgetLeft()),
      addCost: (d: number, m?: string) => (subrequestsThisAlarm++, caps.addCost(d, m)),
      releaseGame: (id: string) => {
        subrequestsThisAlarm++;
        releasedOnAlarm.push(alarmIndex);
        caps.releaseGame(id);
      },
      modelUsable: (m: string) => (subrequestsThisAlarm++, caps.modelUsable(m)),
      markModelUnavailable: (m: string, r: "key" | "outage") => (subrequestsThisAlarm++, caps.markModelUnavailable(m, r)),
    };

    const saved: GameResult[] = [];
    const store = new MemoryStore();
    const run = new GameRun(store, { save: async (_c, r) => void saved.push(r) }, "v-step");
    let clock = 1_700_000_000_000;
    const now = () => (clock += 500);
    await run.init(stepConfig, now);

    // Connect a live SSE viewer BEFORE the first alarm fires and keep it open across all alarms.
    const liveStream = (await run.stream(-1))!;
    const streamPromise = readSse(liveStream);

    const deps = (): RunDeps => ({
      chat,
      jev: countingJev,
      budget,
      callsPerSide: 45,
      recap: true,
      fallback: { guesser: GUESSER_TIERS, answerer: ANSWERER_TIERS },
    });

    let midStepSnap: Awaited<ReturnType<GameRun["debugSnapshot"]>> = null;
    for (;;) {
      alarmIndex++;
      subrequestsThisAlarm = 0;
      const again = await run.run(deps, now);
      subrequestsPerAlarm.push(subrequestsThisAlarm);
      if (alarmIndex === 10) {
        // Between Turn 5 answerer and Turn 6 guesser, cold-rehydrated debugSnapshot stays accurate.
        midStepSnap = await new GameRun(store, undefined, "v-step").debugSnapshot(now);
        expect(releasedOnAlarm).toEqual([]);
      }
      if (again === undefined) break;
      expect(again).toBeLessThanOrEqual(clock);
    }

    // 20 guesser + 20 answerer + 1 finalization alarm = 41 alarms total.
    expect(alarmIndex).toBe(41);
    // Every single alarm stays well under Cloudflare Workers Free's 50-subrequest limit.
    expect(Math.max(...subrequestsPerAlarm)).toBeLessThan(12);
    // Concurrency slot is released ONLY on the final alarm, never between steps.
    expect(releasedOnAlarm).toEqual([41]);

    // Mid-game debugSnapshot between steps reports "running" with exact turns, usage, and transcript.
    expect(midStepSnap).toMatchObject({
      live: true,
      status: "running",
      game: { id: "step-20", turns_used: 5, outcome: null, finished_at: null },
      result: { outcome: null, turnsUsed: 5 },
    });
    expect(midStepSnap!.game.cost_usd).toBeGreaterThan(0);
    expect(midStepSnap!.transcript?.answerer.turns).toHaveLength(5);

    // Live SSE viewer stayed connected across all 41 alarms with zero duplicates/gaps/spurious pauses.
    const streamed = await streamPromise;
    expect(streamed.map((m) => m.id)).toEqual(streamed.map((_, i) => i));
    const events = streamed.map((m) => m.event);
    expect(events.filter((e) => e.type === "start")).toHaveLength(1);
    expect(events.filter((e) => e.type === "paused" || e.type === "resumed")).toEqual([]);
    expect(events.filter((e) => e.type === "question")).toHaveLength(20);
    expect(events.at(-2)).toMatchObject({ type: "result", recap: "pending", coaching: "pending", result: { outcome: "lost", turnsUsed: 20 } });
    expect(events.at(-1)).toEqual({ type: "recap", text: RECAP_TEXT, coaching: COACHING_TEXT });

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      outcome: "lost",
      turnsUsed: 20,
      recap: RECAP_TEXT,
      coaching: COACHING_TEXT,
    });
    expect(saved[0]!.usage.guesser.calls).toBe(20);
    expect(saved[0]!.usage.answerer.calls).toBe(40); // 20 bash + 20 answer
    expect(saved[0]!.usage.judge.calls).toBe(20); // 20 checkQuestionWin calls
  });

  it("survives cold DO restarts between every alarm step with failover, wrong guesses, and recap", async () => {
    const store = new MemoryStore();
    let savedResult: GameResult | undefined;
    let savedTranscript: Transcript | undefined;
    const archive = {
      async save(_c: GameConfig, r: GameResult, t?: Transcript) {
        savedResult = r;
        savedTranscript = t;
      },
    };
    const cfg: GameConfig = { ...autoConfig, id: "cold-step" };
    await new GameRun(store, archive).init(cfg);

    const caps = new Caps();
    // Turn 2 guesser trips Hydrogen (outage) -> hands off to Opus; Turn 3 answerer trips Opus (outOfCredit) -> skips tripped Hydrogen and hands off to Haiku.
    const chat = new RoleClient({
      [`guesser:${HYDROGEN}`]: [ask("Is it in Europe?"), outage()],
      [`guesser:${OPUS}`]: [guess("Big Ben"), ask("Is it tall?"), guess("Eiffel Tower")],
      [`answerer:${OPUS}`]: [yes(), outOfCredit()],
      [`answerer:${HAIKU}`]: [yes()],
    });
    const chatWithRecap: ChatClient = {
      async chat(req) {
        if (req.messages[0]?.content === RECAP_SYSTEM) return reply("Switched models cleanly and landed on Eiffel Tower.", undefined, 0.002);
        return chat.chat(req);
      },
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let steps = 0;
      for (;;) {
        steps++;
        // Brand-new GameRun instance on every single alarm to simulate DO eviction between steps.
        const fresh = new GameRun(store, archive);
        const again = await fresh.run(() => ({ ...freeDeps(chatWithRecap, caps), recap: true }));
        if (again === undefined) break;
      }
      // 4 turns = 8 play steps + 1 finalization step = 9 alarms.
      expect(steps).toBe(9);
    } finally {
      errors.mockRestore();
    }

    expect(savedResult).toMatchObject({
      outcome: "won",
      turnsUsed: 4,
      guesser: OPUS,
      answerer: HAIKU,
      recap: "Switched models cleanly and landed on Eiffel Tower.",
    });
    // Transcript preserves guesserPrior (Hydrogen before Opus) and answerer turns + wrong guess note.
    expect(savedTranscript!.guesser.filter((m) => m.role === "system")).toHaveLength(2);
    expect(savedTranscript!.answerer.turns.map((t) => t.question)).toEqual(["Is it in Europe?", "Is it tall?", "Is it tall?"]);
    const haikuAnsReq = chat.requests.find((r) => r.role === "answerer" && r.model === HAIKU)!;
    expect(haikuAnsReq.messages[1]).toEqual({ role: "user", content: '(The player guessed "Big Ben"; that was wrong.)\nIs it tall?' });

    // Replayed SSE stream has strictly contiguous IDs and a single start event.
    const sse = await readSse((await new GameRun(store).stream(-1))!);
    expect(sse.map((m) => m.id)).toEqual(sse.map((_, i) => i));
    expect(sse.filter((m) => m.event.type === "start")).toHaveLength(1);
    expect(sse.filter((m) => m.event.type === "paused" || m.event.type === "resumed")).toEqual([]);
  });

  it("enforces cumulative GAME_TIMEOUT_MS across alarm steps, releases slot on pause, and carries on with a fresh clock after resume", async () => {
    const store = new MemoryStore();
    const run = new GameRun(store);
    let clock = 1_700_000_000_000;
    const now = () => clock;
    await run.init({ ...config, id: "cum-timeout" }, now);

    const released: number[] = [];
    const chat = new ScriptedClient([ask("Is it in Europe?"), yes(), guess("Eiffel Tower")]);
    const deps = (): RunDeps => ({
      chat,
      jev,
      callsPerSide: 45,
      timeoutMs: 1_000,
      budget: {
        budgetLeft: () => true,
        addCost: () => {},
        releaseGame: () => void released.push(clock),
      },
    });

    // Step 1 (G1) at t0: succeeds, yields without releasing slot.
    expect(await run.run(deps, now)).toBe(clock);
    expect(released).toEqual([]);
    // Step 2 (A1) at t0 + 600ms: succeeds, yields without releasing slot.
    clock += 600;
    expect(await run.run(deps, now)).toBe(clock);
    expect(released).toEqual([]);
    // Step 3 (G2) at t0 + 1_100ms: cumulative elapsed (1100ms) >= timeoutMs (1000ms) -> pauses without calling model.
    clock += 500;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const pauseUntil = await run.run(deps, now);
      expect(pauseUntil).toBe(clock + 60 * 60_000);
    } finally {
      errors.mockRestore();
    }
    expect(await store.get("status")).toBe("paused");
    expect(chat.requests).toHaveLength(2); // G2 was not called.
    expect(released).toEqual([clock]);

    // Resume at +5s: fresh 1000ms clock lets Turn 2 finish cleanly.
    clock += 5_000;
    expect(await run.resume(now)).toBe("ok");
    expect(await driveRun(run, deps, now)).toBeUndefined();
    expect(await run.result()).toMatchObject({ outcome: "won", turnsUsed: 2 });
    expect(released).toEqual([1_700_000_001_100, clock]);
  });

  it("enforces cumulative callsPerSide across stepped alarms including failed failover calls", async () => {
    const store = new MemoryStore();
    const run = new GameRun(store);
    await run.init({ ...autoConfig, id: "cum-calls" });
    const caps = new Caps();
    const chat = new RoleClient({
      // Turn 1 guesser fails on Hydrogen (call 1) then succeeds on Opus (call 2); Turn 2 guesser hits cap (call 3 > 2).
      [`guesser:${HYDROGEN}`]: [outage()],
      [`guesser:${OPUS}`]: [ask("Is it in Europe?"), ask("Is it tall?")],
      [`answerer:${OPUS}`]: [yes()],
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await driveRun(run, () => ({ ...freeDeps(chat, caps), callsPerSide: 2 }));
    } finally {
      errors.mockRestore();
    }
    expect(await run.result()).toMatchObject({ outcome: "error", reason: "guesser went over 2 calls", turnsUsed: 1 });
  });

  it("distinguishes mid-turn crash recovery (interrupted) from intentional alarm yields, and preserves a completed result if finalization crashes", async () => {
    // 1. Mid-turn crash after Turn 1 completes: preserves Turn 1 events/usage/transcript and releases slot.
    const store1 = new MemoryStore();
    let archived1: GameResult | undefined;
    let transcript1: Transcript | undefined;
    const archive1 = {
      async save(_c: GameConfig, r: GameResult, t?: Transcript) {
        archived1 = r;
        transcript1 = t;
      },
    };
    const released1: string[] = [];
    const run1 = new GameRun(store1, archive1);
    await run1.init({ ...config, id: "crash-mid" });
    const chat1 = new ScriptedClient([ask("Is it in Europe?"), yes(), guess("Eiffel Tower")]);
    const deps1 = (): RunDeps => ({
      chat: chat1,
      jev,
      callsPerSide: 45,
      budget: { budgetLeft: () => true, addCost: () => {}, releaseGame: (id) => void released1.push(id) },
    });
    // Complete Turn 1 (2 alarms -> status is "stepping").
    expect(await run1.run(deps1)).toBeDefined();
    expect(await run1.run(deps1)).toBeDefined();
    expect(await store1.get("status")).toBe("stepping");
    expect(released1).toEqual([]);

    // Simulate an unexpected isolate crash during Turn 2 (status stuck at "running").
    await store1.put("status", "running");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const recovered = new GameRun(store1, archive1);
      expect(await recovered.run(deps1)).toBeUndefined();
    } finally {
      errors.mockRestore();
    }
    expect(archived1).toMatchObject({ outcome: "error", reason: "interrupted", turnsUsed: 1 });
    expect(archived1!.usage.guesser.calls).toBe(1);
    expect(archived1!.usage.answerer.calls).toBe(1);
    expect(transcript1!.answerer.turns).toHaveLength(1);
    expect(released1).toEqual(["crash-mid"]);

    // 2. Crash during finalization alarm (play already won, finalResult persisted): preserves the win.
    const store2 = new MemoryStore();
    let archived2: GameResult | undefined;
    const archive2 = { async save(_c: GameConfig, r: GameResult) { archived2 = r; } };
    const released2: string[] = [];
    const run2 = new GameRun(store2, archive2);
    await run2.init({ ...config, id: "crash-final" });
    const chat2 = new ScriptedClient([guess("Eiffel Tower")]);
    const deps2 = (): RunDeps => ({
      chat: chat2,
      jev,
      callsPerSide: 45,
      recap: true,
      budget: { budgetLeft: () => true, addCost: () => {}, releaseGame: (id) => void released2.push(id) },
    });
    // G1 + J1 win -> yields for finalization alarm (status === "stepping" with finalResult).
    expect(await run2.run(deps2)).toBeDefined();
    expect(await run2.run(deps2)).toBeDefined();
    expect(await store2.get("status")).toBe("stepping");
    expect(released2).toEqual([]);

    // Simulate crash during the finalization alarm.
    await store2.put("status", "running");
    const recovered2 = new GameRun(store2, archive2);
    expect(await recovered2.run(deps2)).toBeUndefined();
    expect(archived2).toMatchObject({ outcome: "won", turnsUsed: 1 });
    expect(released2).toEqual(["crash-final"]);
  });

  it("fails open in checkQuestionWin across stepped alarms and still evaluates Jev on every ask_question", async () => {
    const store = new MemoryStore();
    const run = new GameRun(store);
    await run.init({ ...config, id: "fail-open-step" });
    const chat = new ScriptedClient([ask("Is it in Europe?"), yes(), ask("Is it a tower?"), yes(), guess("Eiffel Tower")]);
    let jevAttempts = 0;
    const flakyJev: JevClient = {
      async decide(_s, questions) {
        jevAttempts++;
        if (jevAttempts === 1) throw new Error("jev 503");
        const answers = Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "noul" as const, noul: 0.01 }]));
        return { answers, usage: { ...emptyUsage(), calls: 1, cost: 0.0001 } };
      },
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await driveRun(run, () => ({ chat, jev: flakyJev, callsPerSide: 45 }));
      expect(errors).toHaveBeenCalledWith("question win check failed", { game: "fail-open-step", error: "jev 503" });
    } finally {
      errors.mockRestore();
    }
    expect(jevAttempts).toBe(2); // Called on both ask_question turns (make_guess matched alias).
    expect(await run.result()).toMatchObject({ outcome: "won", turnsUsed: 3 });
  });

  it("gives Jev 2 attempts for the question win check, and the default for guess judging", async () => {
    const run = new GameRun(new MemoryStore());
    await run.init({ ...config, id: "win-check-attempts" });
    const chat = new ScriptedClient([ask("Is it in Europe?"), yes(), guess("Big Ben"), guess("Eiffel Tower")]);
    const calls: Array<{ keys: string; attempts: number | undefined }> = [];
    const spyJev: JevClient = {
      async decide(_s, questions, opts) {
        calls.push({ keys: Object.keys(questions).join(), attempts: opts?.attempts });
        const answers = Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "noul" as const, noul: 0.01 }]));
        return { answers, usage: { ...emptyUsage(), calls: 1, cost: 0.0001 } };
      },
    };
    await driveRun(run, () => ({ chat, jev: spyJev, callsPerSide: 45 }));
    expect(calls).toEqual([
      { keys: "is_guess,same", attempts: 2 },
      { keys: "same", attempts: undefined },
    ]);
  });

  it("caps a looping bash answerer in live games (soft warning then forfeit without tripping failover) while leaving benchmark LlmAnswerer unbounded", async () => {
    // 1. Live game: 8 bash rounds + 1 warning -> answering on the next call succeeds cleanly.
    const storeOk = new MemoryStore();
    const runOk = new GameRun(storeOk);
    await runOk.init({ ...autoConfig, id: "bash-warn-ok" });
    const capsOk = new Caps();
    const chatOk = new RoleClient({
      [`guesser:${HYDROGEN}`]: [ask("Is it in Europe?"), guess("Eiffel Tower")],
      [`answerer:${OPUS}`]: [
        ...Array.from({ length: MAX_BASH_ROUNDS + 1 }, (_, i) => reply(null, [toolCall("bash", { command: `echo r-${i}` })])),
        yes(),
      ],
    });
    await driveRun(runOk, () => freeDeps(chatOk, capsOk));
    expect(await runOk.result()).toMatchObject({ outcome: "won", turnsUsed: 2 });
    expect(chatOk.calls("answerer")).toHaveLength(MAX_BASH_ROUNDS + 2);

    // 2. Live game: continuing to call bash after the warning forfeits cleanly without tripping failover.
    const store = new MemoryStore();
    const run = new GameRun(store);
    await run.init({ ...autoConfig, id: "bash-loop" });
    const caps = new Caps();
    const bashCalls = Array.from({ length: MAX_BASH_ROUNDS + 5 }, (_, i) =>
      reply(null, [toolCall("bash", { command: `echo round-${i}` })]),
    );
    const chat = new RoleClient({
      [`guesser:${HYDROGEN}`]: [ask("Is it in Europe?")],
      [`answerer:${OPUS}`]: bashCalls,
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await driveRun(run, () => freeDeps(chat, caps));
    } finally {
      errors.mockRestore();
    }
    expect(await run.result()).toMatchObject({ outcome: "forfeit", forfeitBy: "answerer" });
    // MAX_BASH_ROUNDS executed + 1 warning + 1 repeat that triggers AnswerFormatError.
    expect(chat.calls("answerer")).toHaveLength(MAX_BASH_ROUNDS + 2);
    expect(caps.modelUsable(OPUS)).toBe(true);
  });

  it("falls back to inline finish if persisting finalStep throws, and does not prematurely release the slot on a mid-step storage error", async () => {
    // 1. Storage throws when saving finalization step after a win -> finishes inline with recap & archive.
    const inner1 = new MemoryStore();
    let failStepPut = false;
    const store1 = {
      get: inner1.get.bind(inner1),
      list: inner1.list.bind(inner1),
      delete: inner1.delete.bind(inner1),
      async put(k: string, v: unknown) {
        if (failStepPut && k === "step") throw new Error("storage blip");
        return inner1.put(k, v);
      },
    };
    const saved1: GameResult[] = [];
    const released1: string[] = [];
    const run1 = new GameRun(store1, { save: async (_c, r) => void saved1.push(r) });
    await run1.init({ ...config, id: "persist-win" });
    const script1 = [guess("Eiffel Tower")];
    const chat1: ChatClient = {
      async chat(req) {
        if (req.messages[0]?.content === RECAP_SYSTEM) return reply("Nailed it on turn 1.", undefined, 0.002);
        return script1.shift()!;
      },
    };
    const deps1 = (): RunDeps => ({
      chat: chat1,
      jev,
      callsPerSide: 45,
      recap: true,
      budget: { budgetLeft: () => true, addCost: () => {}, releaseGame: (id) => void released1.push(id) },
    });
    // Step 1 (G1) succeeds and persists.
    expect(await run1.run(deps1)).toBeDefined();
    // Step 2 (J1 win): storage fails on saving finalStep -> falls back to inline finish().
    failStepPut = true;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await run1.run(deps1)).toBeUndefined();
    } finally {
      errors.mockRestore();
    }
    expect(saved1).toHaveLength(1);
    expect(saved1[0]).toMatchObject({ outcome: "won", turnsUsed: 1, recap: "Nailed it on turn 1." });
    expect(released1).toEqual(["persist-win"]);

    // 2. Storage throws on a mid-game step put -> run() rethrows without releasing the concurrency slot.
    const inner2 = new MemoryStore();
    const store2 = {
      get: inner2.get.bind(inner2),
      list: inner2.list.bind(inner2),
      delete: inner2.delete.bind(inner2),
      async put(k: string, v: unknown) {
        if (k === "step") throw new Error("transient storage error");
        return inner2.put(k, v);
      },
    };
    const released2: string[] = [];
    const run2 = new GameRun(store2);
    await run2.init({ ...config, id: "persist-mid" });
    await expect(
      run2.run(() => ({
        chat: new ScriptedClient([ask("Is it in Europe?")]),
        jev,
        callsPerSide: 45,
        budget: { budgetLeft: () => true, addCost: () => {}, releaseGame: (id) => void released2.push(id) },
      })),
    ).rejects.toThrow("transient storage error");
    expect(released2).toEqual([]);
  });

  it("recovers unarchived finalResult after a crash during recap (status === done) and closes pending SSE streams", async () => {
    const store = new MemoryStore();
    const saved: GameResult[] = [];
    const released: string[] = [];
    const archive = { save: async (_c: GameConfig, r: GameResult) => void saved.push(r) };
    const run = new GameRun(store, archive);
    await run.init({ ...config, id: "crash-recap" });
    const chat = new ScriptedClient([guess("Eiffel Tower")]);
    const deps = (): RunDeps => ({
      chat,
      jev,
      callsPerSide: 45,
      recap: true,
      budget: { budgetLeft: () => true, addCost: () => {}, releaseGame: (id) => void released.push(id) },
    });
    // G1 + J1 win -> yields to finalization step (`step.finalResult` is stored).
    expect(await run.run(deps)).toBeDefined();
    expect(await run.run(deps)).toBeDefined();

    // Simulate crash during recap: `result` with recap: "pending" was emitted and status = "done" was written,
    // but neither recap nor archive.save nor clearCheckpoints ran yet.
    const step = (await store.get<any>("step"))!;
    await store.put("e:00004", { type: "result", result: { ...step.finalResult, events: step.play.events }, recap: "pending" });
    await store.put("status", "done");

    const recovered = new GameRun(store, archive);
    expect(await recovered.run(deps)).toBeUndefined();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ outcome: "won", turnsUsed: 1 });
    expect(released).toEqual(["crash-recap"]);
    expect(await store.get("step")).toBeUndefined();

    const sse = (await readSse((await recovered.stream(-1))!)).map((m) => m.event);
    expect(sse.at(-1)).toEqual({ type: "recap" });
  });

  it("keeps original pause clock if a resumed game succeeds on guesser then fails on answerer of the same turn, and pauses after repeated SubrequestBudgetError", async () => {
    // 1. Stuck pause across half-step: pause on Turn 1 guesser at t0 -> resume at t0+5s -> guesser succeeds (events still 0)
    //    -> answerer fails on next alarm -> keeps original t0 + PAUSE_MS clock.
    const store1 = new MemoryStore();
    const run1 = new GameRun(store1);
    let clock = 1_700_000_000_000;
    const now = () => clock;
    await run1.init({ ...config, id: "stuck-half" }, now);
    const chat1 = new ScriptedClient([
      () => {
        throw outage();
      },
      ask("Is it in Europe?"),
      () => {
        throw outage();
      },
    ]);
    const deps1 = (): RunDeps => ({ chat: chat1, jev, callsPerSide: 45 });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const pause1 = await driveRun(run1, deps1, now);
      expect(pause1).toBe(1_700_000_000_000 + 60 * 60_000);
      clock += 5_000;
      expect(await run1.resume(now)).toBe("ok");
      const pause2 = await driveRun(run1, deps1, now);
      expect(pause2).toBe(1_700_000_000_000 + 60 * 60_000);
    } finally {
      errors.mockRestore();
    }

    // 2. Repeated SubrequestBudgetError at the same checkpoint yields twice then pauses cleanly without tripping breaker.
    const store2 = new MemoryStore();
    const run2 = new GameRun(store2);
    const caps2 = new Caps();
    await run2.init({ ...autoConfig, id: "budget-exhaust" }, now);
    const budgetChat: ChatClient = {
      async chat() {
        throw new SubrequestBudgetError(40);
      },
    };
    const errors2 = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const a1 = await run2.run(() => freeDeps(budgetChat, caps2), now);
      expect(a1).toBe(clock + 1_000);
      expect(await store2.get("status")).toBe("stepping");
      clock = a1!;
      const a2 = await run2.run(() => freeDeps(budgetChat, caps2), now);
      expect(a2).toBe(clock + 1_000);
      expect(await store2.get("status")).toBe("stepping");
      clock = a2!;
      const a3 = await run2.run(() => freeDeps(budgetChat, caps2), now);
      expect(a3).toBe(clock + 60 * 60_000);
      expect(await store2.get("status")).toBe("paused");
      expect(caps2.modelUsable(HYDROGEN)).toBe(true);
    } finally {
      errors2.mockRestore();
    }
  });

  it("reconciles announced model events when a step yields on SubrequestBudgetError after a mid-step handoff", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1. Answerer hands off Opus -> Hydrogen, then Hydrogen hits SubrequestBudgetError before checkpoint.
      //    On retry (even after cold DO restart), Opus runs again and succeeds; the stream emits a corrective model event.
      const store1 = new MemoryStore();
      await new GameRun(store1).init({ ...autoConfig, id: "handoff-budget-ans" });
      const caps1 = new Caps();
      const chat1 = new RoleClient({
        [`guesser:${HYDROGEN}`]: [ask("Is it in Europe?"), guess("Eiffel Tower")],
        [`answerer:${OPUS}`]: [outage(), yes()],
        [`answerer:${HYDROGEN}`]: [new SubrequestBudgetError(40)],
      });
      const deps1 = () => freeDeps(chat1, caps1);

      // Step 1: Turn 1 guesser asks Q1.
      expect(await new GameRun(store1).run(deps1)).toBeDefined();
      // Step 2: Opus fails -> hands off to Hydrogen -> Hydrogen throws SubrequestBudgetError -> yields to next alarm.
      expect(await new GameRun(store1).run(deps1)).toBeDefined();
      expect(await store1.get("status")).toBe("stepping");
      // Finish the rest of the game on fresh GameRun instances (cold DO restart between alarms).
      for (;;) {
        const again = await new GameRun(store1).run(deps1);
        if (again === undefined) break;
      }

      const res1 = (await new GameRun(store1).result())!;
      expect(res1).toMatchObject({ outcome: "won", turnsUsed: 2, guesser: HYDROGEN, answerer: OPUS });
      expect(chat1.calls("answerer")).toEqual([OPUS, HYDROGEN, OPUS]);
      const events1 = (await readSse((await new GameRun(store1).stream(-1))!)).map((m) => m.event);
      const ansModels1 = events1.filter((e) => e.type === "model" && e.side === "answerer");
      expect(ansModels1).toEqual([
        { type: "model", side: "answerer", model: HYDROGEN },
        { type: "model", side: "answerer", model: OPUS },
      ]);
      expect(events1.filter((e) => e.type === "model" && e.side === "guesser")).toEqual([]);

      // 2. Guesser hands off Hydrogen -> Opus, then Opus hits SubrequestBudgetError before checkpoint.
      //    On retry, Hydrogen runs again and wins; last model event for guesser matches Hydrogen.
      const store2 = new MemoryStore();
      await new GameRun(store2).init({ ...autoConfig, id: "handoff-budget-guess" });
      const caps2 = new Caps();
      const chat2 = new RoleClient({
        [`guesser:${HYDROGEN}`]: [outage(), guess("Eiffel Tower")],
        [`guesser:${OPUS}`]: [new SubrequestBudgetError(40)],
      });
      const deps2 = () => freeDeps(chat2, caps2);

      // Step 1: Hydrogen fails -> hands off to Opus -> Opus hits SubrequestBudgetError -> yields.
      expect(await new GameRun(store2).run(deps2)).toBeDefined();
      expect(await store2.get("status")).toBe("stepping");
      for (;;) {
        const again = await new GameRun(store2).run(deps2);
        if (again === undefined) break;
      }

      const res2 = (await new GameRun(store2).result())!;
      expect(res2).toMatchObject({ outcome: "won", turnsUsed: 1, guesser: HYDROGEN, answerer: OPUS });
      expect(chat2.calls("guesser")).toEqual([HYDROGEN, OPUS, HYDROGEN]);
      const events2 = (await readSse((await new GameRun(store2).stream(-1))!)).map((m) => m.event);
      expect(events2.filter((e) => e.type === "model" && e.side === "guesser")).toEqual([
        { type: "model", side: "guesser", model: OPUS },
        { type: "model", side: "guesser", model: HYDROGEN },
      ]);
      expect(events2.filter((e) => e.type === "model" && e.side === "answerer")).toEqual([]);

      // 3. When the retried original model fails again and hands off, the final model event matches the model that answered.
      const store3 = new MemoryStore();
      await new GameRun(store3).init({ ...autoConfig, id: "handoff-budget-rehandoff" });
      const caps3 = new Caps();
      const chat3 = new RoleClient({
        [`guesser:${HYDROGEN}`]: [ask("Is it in Europe?"), guess("Eiffel Tower")],
        [`answerer:${OPUS}`]: [outage(), outOfCredit()],
        [`answerer:${HYDROGEN}`]: [new SubrequestBudgetError(40), yes()],
      });
      const deps3 = () => freeDeps(chat3, caps3);
      for (;;) {
        const again = await new GameRun(store3).run(deps3);
        if (again === undefined) break;
      }

      const res3 = (await new GameRun(store3).result())!;
      expect(res3).toMatchObject({ outcome: "won", turnsUsed: 2, guesser: HYDROGEN, answerer: HYDROGEN });
      expect(chat3.calls("answerer")).toEqual([OPUS, HYDROGEN, OPUS, HYDROGEN]);
      const events3 = (await readSse((await new GameRun(store3).stream(-1))!)).map((m) => m.event);
      const ansModels3 = events3.filter((e) => e.type === "model" && e.side === "answerer");
      expect(ansModels3).toEqual([
        { type: "model", side: "answerer", model: HYDROGEN },
        { type: "model", side: "answerer", model: OPUS },
        { type: "model", side: "answerer", model: HYDROGEN },
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  it("reconciles announced model events when a game pauses after a mid-step handoff and later resumes", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const waitForAbort = (signal?: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    try {
      // 1. Answerer hands off Opus -> Hydrogen, then Hydrogen hits the game timeout and pauses.
      //    On resume, Opus runs again and answers; last model event for answerer matches Opus.
      const store1 = new MemoryStore();
      const run1 = new GameRun(store1);
      await run1.init({ ...autoConfig, id: "handoff-pause-ans" });
      const caps1 = new Caps();
      let ansOpusCalls = 0;
      let ansHydroCalls = 0;
      const guesserQueue1 = [ask("Is it in Europe?"), guess("Eiffel Tower")];
      const chat1: ChatClient = {
        async chat(req, signal) {
          const isAnswerer = req.tools?.some((t) => t.function.name === "bash");
          if (!isAnswerer) return guesserQueue1.shift()!;
          if (req.model === OPUS) {
            if (++ansOpusCalls === 1) throw outage();
            return yes();
          }
          if (req.model === HYDROGEN) {
            ansHydroCalls++;
            return waitForAbort(signal);
          }
          throw new Error(`unexpected model ${req.model}`);
        },
      };
      // Step 1: Turn 1 guesser succeeds with generous timeout.
      expect(await run1.run(() => ({ ...freeDeps(chat1, caps1), timeoutMs: 5_000 }))).toBeDefined();
      // Step 2: Answerer hands off to Hydrogen, which stalls until game timeout -> pauses.
      const pause1 = await run1.run(() => ({ ...freeDeps(chat1, caps1), timeoutMs: 25 }));
      expect(pause1).toBeDefined();
      expect(await store1.get("status")).toBe("paused");
      expect(ansHydroCalls).toBe(1);

      // Resume on a fresh GameRun instance -> Opus answers and game finishes.
      const resumed1 = new GameRun(store1);
      expect(await resumed1.resume()).toBe("ok");
      await driveRun(resumed1, () => ({ ...freeDeps(chat1, caps1), timeoutMs: 5_000 }));

      expect(await resumed1.result()).toMatchObject({ outcome: "won", turnsUsed: 2, guesser: HYDROGEN, answerer: OPUS });
      expect(ansOpusCalls).toBe(2);
      const events1 = (await readSse((await resumed1.stream(-1))!)).map((m) => m.event);
      expect(events1.some((e) => e.type === "paused")).toBe(true);
      expect(events1.some((e) => e.type === "resumed")).toBe(true);
      expect(events1.filter((e) => e.type === "model" && e.side === "answerer")).toEqual([
        { type: "model", side: "answerer", model: HYDROGEN },
        { type: "model", side: "answerer", model: OPUS },
      ]);
      expect(events1.filter((e) => e.type === "model" && e.side === "guesser")).toEqual([]);

      // 2. Guesser hands off Hydrogen -> Opus, then Opus hits the game timeout and pauses.
      //    On resume, Hydrogen runs again and wins; last model event for guesser matches Hydrogen.
      const store2 = new MemoryStore();
      const run2 = new GameRun(store2);
      await run2.init({ ...autoConfig, id: "handoff-pause-guess" });
      const caps2 = new Caps();
      let gHydroCalls = 0;
      let gOpusCalls = 0;
      const chat2: ChatClient = {
        async chat(req, signal) {
          if (req.model === HYDROGEN) {
            if (++gHydroCalls === 1) throw outage();
            return guess("Eiffel Tower");
          }
          if (req.model === OPUS) {
            gOpusCalls++;
            return waitForAbort(signal);
          }
          throw new Error(`unexpected model ${req.model}`);
        },
      };
      expect(await run2.run(() => ({ ...freeDeps(chat2, caps2), timeoutMs: 25 }))).toBeDefined();
      expect(await store2.get("status")).toBe("paused");
      expect(gOpusCalls).toBe(1);

      const resumed2 = new GameRun(store2);
      expect(await resumed2.resume()).toBe("ok");
      await driveRun(resumed2, () => ({ ...freeDeps(chat2, caps2), timeoutMs: 5_000 }));

      expect(await resumed2.result()).toMatchObject({ outcome: "won", turnsUsed: 1, guesser: HYDROGEN, answerer: OPUS });
      expect(gHydroCalls).toBe(2);
      const events2 = (await readSse((await resumed2.stream(-1))!)).map((m) => m.event);
      expect(events2.filter((e) => e.type === "model" && e.side === "guesser")).toEqual([
        { type: "model", side: "guesser", model: OPUS },
        { type: "model", side: "guesser", model: HYDROGEN },
      ]);
      expect(events2.filter((e) => e.type === "model" && e.side === "answerer")).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it("emits no extra model events in games without a handoff or in legacy auto streams", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1. Normal multi-step game with a pause/resume and no handoff emits zero model events.
      const store1 = new MemoryStore();
      const run1 = new GameRun(store1);
      await run1.init({ ...autoConfig, id: "no-handoff-clean" });
      const chat1 = new ScriptedClient([
        ask("Is it in Europe?"),
        () => {
          throw outage();
        },
        yes(),
        guess("Eiffel Tower"),
      ]);
      const deps1 = (): RunDeps => ({ chat: chat1, jev, callsPerSide: 45 });
      expect(await driveRun(run1, deps1)).toBeDefined(); // pauses on Turn 1 answerer outage (no fallback list)
      expect(await store1.get("status")).toBe("paused");
      expect(await run1.resume()).toBe("ok");
      expect(await driveRun(run1, deps1)).toBeUndefined();
      const events1 = (await readSse((await run1.stream(-1))!)).map((m) => m.event);
      expect(events1.filter((e) => e.type === "model")).toEqual([]);

      // 2. Legacy in-flight stream whose start event says "auto" with no model event since:
      //    stepping and resuming emits no model events.
      const store2 = new MemoryStore();
      const run2 = new GameRun(store2);
      await run2.init({ ...autoConfig, id: "legacy-auto-clean" });
      const chat2 = new ScriptedClient([ask("Is it in Europe?"), yes(), guess("Eiffel Tower")]);
      // Run Step 1 so a real step checkpoint exists, then rewrite start event to legacy "auto".
      expect(await run2.run(() => freeDeps(chat2, new Caps()))).toBeDefined();
      const start2 = (await store2.get<Extract<StreamEvent, { type: "start" }>>("e:00000"))!;
      await store2.put("e:00000", { ...start2, guesser: "auto", answerer: "auto" });

      await driveRun(new GameRun(store2), () => freeDeps(chat2, new Caps()));
      expect(await new GameRun(store2).result()).toMatchObject({ outcome: "won", turnsUsed: 2, guesser: HYDROGEN, answerer: OPUS });
      const events2 = (await readSse((await new GameRun(store2).stream(-1))!)).map((m) => m.event);
      expect(events2[0]).toMatchObject({ type: "start", guesser: "auto", answerer: "auto" });
      expect(events2.filter((e) => e.type === "model")).toEqual([]);

      // 3. Legacy "auto" stream where one side hands off and then yields on SubrequestBudgetError:
      //    only the side that announced a model gets reconciled; the untouched "auto" side gets no model event.
      const store3 = new MemoryStore();
      await new GameRun(store3).init({ ...autoConfig, id: "legacy-auto-handoff" });
      const caps3 = new Caps();
      const chat3 = new RoleClient({
        [`guesser:${HYDROGEN}`]: [ask("Is it in Europe?"), guess("Eiffel Tower")],
        [`answerer:${OPUS}`]: [outage(), yes()],
        [`answerer:${HYDROGEN}`]: [new SubrequestBudgetError(40)],
      });
      const deps3 = () => freeDeps(chat3, caps3);
      // Step 1: Turn 1 guesser asks Q1; rewrite start event to legacy "auto".
      expect(await new GameRun(store3).run(deps3)).toBeDefined();
      const start3 = (await store3.get<Extract<StreamEvent, { type: "start" }>>("e:00000"))!;
      await store3.put("e:00000", { ...start3, guesser: "auto", answerer: "auto" });
      // Step 2: answerer hands off Opus -> Hydrogen -> SubrequestBudgetError; Step 3+: Opus recovers and game finishes.
      for (;;) {
        const again = await new GameRun(store3).run(deps3);
        if (again === undefined) break;
      }
      const events3 = (await readSse((await new GameRun(store3).stream(-1))!)).map((m) => m.event);
      expect(events3.filter((e) => e.type === "model")).toEqual([
        { type: "model", side: "answerer", model: HYDROGEN },
        { type: "model", side: "answerer", model: OPUS },
      ]);
    } finally {
      errors.mockRestore();
    }
  });
});
