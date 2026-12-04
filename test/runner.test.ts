import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pendingJobs, runJobs, type Job } from "../src/bench/runner";
import { gameId, type StoredTarget } from "../src/bench/store";
import type { JevClient } from "../src/engine/jev";
import type { ChatClient, ChatRequest, ChatResponse } from "../src/engine/chat";
import { emptyUsage, type GameResult } from "../src/engine/types";
import { Caps } from "../src/relay/caps";
import type { StreamEvent } from "../src/server/events";
import { type GameConfig, GameRun, hashPlayToken } from "../src/server/runner";
import { MemoryStore, ScriptedClient, reply, toolCall } from "./helpers";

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
  payer: { kind: "free", visitor: "ip" },
};

const ask = (q: string) => reply(null, [toolCall("ask_question", { question: q })]);
const guess = (g: string) => reply(null, [toolCall("make_guess", { guess: g })]);
const yes = () => reply("Yes\nIt's in Paris [L3].");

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
    await run.run(() => ({ chat, jev, callsPerSide: 45 }));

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

  it("charges every call to the daily budget and ends with error when it runs out", async () => {
    const { run } = await newGame();
    const caps = new Caps({ dailyBudget: 0.0025, gamesPerVisitor: 5, callsPerGame: 45, judgeCallsPerVisitor: 10, reportsPerVisitor: 10 });
    const chat = new ScriptedClient([ask("Q1?"), yes(), ask("Q2?"), yes(), ask("Q3?")]);
    await run.run(() => ({ chat, jev, budget: caps, callsPerSide: 45 }));

    expect(await run.result()).toMatchObject({ outcome: "error", reason: "free games are out of budget for today", turnsUsed: 2 });
    expect(chat.requests).toHaveLength(3);
    expect(caps.status("anyone").available).toBe(false);
  });

  it("caps model calls per side", async () => {
    const { run } = await newGame();
    const chat = new ScriptedClient([ask("Q1?"), yes(), ask("Q2?"), yes()]);
    await run.run(() => ({ chat, jev, callsPerSide: 1 }));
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
    const playing = run.run(() => ({ chat, jev, callsPerSide: 45 }));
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
    await run.run(() => ({ chat: new ScriptedClient([guess("Eiffel Tower")]), jev, callsPerSide: 45 }));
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

  it("lets an already-started human Auto game finish after its tier budget is exhausted while billing per-model spend", async () => {
    // 1. AI free game records Hydrogen spend into both global spent and spentByModel.
    const aiCaps = new Caps();
    const aiRun = new GameRun(new MemoryStore());
    await aiRun.init({ ...config, id: "ai-h", guesser: "google/gemini-4-hydrogen", answerer: "google/gemini-4-hydrogen" });
    const aiChat = new ScriptedClient([ask("Is it in Europe?"), yes(), guess("Eiffel Tower")]);
    await aiRun.run(() => ({ chat: aiChat, jev, budget: aiCaps, callsPerSide: 45 }));
    expect(aiCaps.snapshot().spentByModel?.["google/gemini-4-hydrogen"]).toBeCloseTo(0.003, 6);

    // 2. Human Auto game pinned to Haiku keeps playing even after both global ($2) and Haiku's tier budget
    //    are exhausted mid-game (including multi-step bash tool calls), while still billing addCost(cost, model).
    const caps = new Caps({
      dailyBudget: 2,
      gamesPerVisitor: 5,
      callsPerGame: 45,
      judgeCallsPerVisitor: 10,
      reportsPerVisitor: 10,
      humanAutoTiers: [
        { model: "google/gemini-4-hydrogen", dailyBudget: 2 },
        { model: "anthropic/claude-haiku-5.5", dailyBudget: 0.0015 },
      ],
    });
    caps.addCost(2.1, "google/gemini-4-hydrogen");
    expect(caps.budgetLeft()).toBe(false);
    expect(caps.pickHumanAutoModel()).toBe("anthropic/claude-haiku-5.5");

    const token = "secret-play-token";
    const humanRun = new GameRun(new MemoryStore());
    await humanRun.init({
      ...config,
      id: "h-auto",
      guesser: "human",
      answerer: "anthropic/claude-haiku-5.5",
      answererAuto: true,
      mode: "human",
      playTokenHash: await hashPlayToken(token),
      payer: { kind: "free", visitor: "ip" },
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
      // Turn 1: single answer call ($0.001) -> Haiku spent = 0.001 < 0.0015
      yes(),
      // Turn 2: bash tool call ($0.001 -> crosses 0.0015 mid-turn) + answer call ($0.001) -> still completes
      reply(null, [toolCall("bash", { command: "cat /article.md" })]),
      yes(),
      // Turn 3: starts after Haiku's tier budget is already exhausted -> still completes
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
    expect(caps.modelBudgetLeft("anthropic/claude-haiku-5.5")).toBe(false);
    expect(caps.pickHumanAutoModel()).toBeNull();

    const t3 = await humanRun.playTurn({ text: "Is it metal?", playToken: token }, () => ({
      chat: humanChat,
      jev: humanJev,
      budget: caps,
      callsPerSide: 45,
    }));
    expect(t3.ok).toBe(true);
    expect(humanChat.requests).toHaveLength(4);
    expect(caps.snapshot().spentByModel?.["anthropic/claude-haiku-5.5"]).toBeCloseTo(0.004, 6);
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
      // Guesser calls carry reasoningEffort; answerer calls never carry guesser's effort; bare job omits it.
      expect(seenRequests).toEqual([
        { model: "openai/gpt-5.6-sol", reasoningEffort: "low" },
        { model: "google/gemini-4-hydrogen", reasoningEffort: undefined },
        { model: "openai/gpt-5.6-sol", reasoningEffort: "low" },
        { model: "openai/gpt-5.6-sol", reasoningEffort: "high" },
        { model: "google/gemini-4-hydrogen", reasoningEffort: undefined },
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
