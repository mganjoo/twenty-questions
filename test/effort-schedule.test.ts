import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { comparePaired, loadCostBaseline, parseBenchArgs, runBench } from "../src/bench/cli";
import {
  EFFORT_EXPERIMENT_ARMS,
  formatBenchGuesserSpec,
  parseBenchGuesserSpec,
} from "../src/bench/config";
import {
  compareRuns,
  costBaselineFromResults,
  estimateArmCost,
  estimateRunCost,
  formatPairedEffortReport,
  mergeResultsPreferPrimary,
  pairedEffortReport,
} from "../src/bench/compare";
import { type Job, jobGameId, pendingJobs, runJobs } from "../src/bench/runner";
import {
  type BenchStore,
  type StoredTarget,
  gameId,
  resolveBenchStore,
  validatePathSegment,
  writeJson,
} from "../src/bench/store";
import type { ChatClient, ChatRequest, ChatResponse, ReasoningEffort } from "../src/engine/chat";
import {
  type EffortSchedule,
  LlmGuesser,
  effortScheduleSlug,
  formatEffortSchedule,
  normalizeEffortSchedule,
  parseEffortSchedule,
  resolveScheduledEffort,
} from "../src/engine/guesser";
import type { JevClient } from "../src/engine/jev";
import { formatGuesserKey, leaderboard, parseGuesserSpec } from "../src/engine/scoring";
import { type GameResult, type GuesserCall, emptyUsage } from "../src/engine/types";
import { ScriptedClient, reply, toolCall } from "./helpers";

const NEON = "google/gemini-4-neon";
const ARM_MED = `${NEON}@medium`;
const ARM_HIGH = `${NEON}@high`;
const ARM_SCHED = `${NEON}@medium>high@10`;

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tq-effort-sched-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const fakeJev: JevClient = {
  async decide() {
    return {
      answers: { same_entity: { type: "noul", noul: 0.99 } },
      usage: { ...emptyUsage(), calls: 1, promptTokens: 10, completionTokens: 1, cost: 0.0001 },
    };
  },
};

function makeCall(turn: number, cost: number, opts: { kind?: GuesserCall["kind"]; reasoningTokens?: number } = {}): GuesserCall {
  return {
    turn,
    kind: opts.kind ?? "turn",
    promptTokens: 400 + turn * 20,
    completionTokens: 120,
    cachedTokens: 200,
    ...(opts.reasoningTokens !== undefined ? { reasoningTokens: opts.reasoningTokens } : {}),
    cost,
    latencyMs: 500,
    toolCallArgsBytes: 32,
    reasoningTextBytes: 0,
    reasoningDetailsBytes: 0,
  };
}

function makeSyntheticGame(o: {
  guesser?: string;
  effort?: ReasoningEffort;
  effortSchedule?: string;
  targetId: string;
  outcome?: GameResult["outcome"];
  turnsUsed: number;
  guesserCost: number;
  answererCost?: number;
  answerer?: string;
  trial?: number;
  guesserCalls?: GuesserCall[];
}): GameResult {
  const guesser = o.guesser ?? NEON;
  const trial = o.trial ?? 1;
  return {
    id: gameId(guesser, o.targetId, trial, o.effort, o.effortSchedule),
    target: { id: o.targetId, title: o.targetId, category: "place", revid: 1 },
    guesser,
    ...(o.effort !== undefined ? { guesserEffort: o.effort } : {}),
    ...(o.effortSchedule !== undefined ? { guesserEffortSchedule: o.effortSchedule } : {}),
    answerer: o.answerer ?? "anthropic/claude-opus-5.5@low",
    revealCategory: true,
    outcome: o.outcome ?? "won",
    turnsUsed: o.turnsUsed,
    events: [],
    usage: {
      guesser: {
        ...emptyUsage(),
        calls: o.guesserCalls?.length ?? o.turnsUsed,
        promptTokens: 5000,
        completionTokens: 1000,
        cachedTokens: 2000,
        cost: o.guesserCost,
      },
      answerer: { ...emptyUsage(), calls: o.turnsUsed, cost: o.answererCost ?? 0.03 },
      judge: { ...emptyUsage(), calls: 1, cost: 0.0001 },
    },
    ...(o.guesserCalls ? { guesserCalls: o.guesserCalls } : {}),
    durationMs: 10_000,
    startedAt: "2026-12-13T00:00:00.000Z",
  };
}

describe("effort schedule parsing, validation, and resolution", () => {
  it("parses single-step and multi-step schedules and resolves the right effort on every turn", () => {
    const sched = parseEffortSchedule("medium>high@10");
    expect(sched).toEqual({ initial: "medium", steps: [{ fromTurn: 10, effort: "high" }] });
    expect(formatEffortSchedule(sched)).toBe("medium>high@10");
    expect(effortScheduleSlug(sched)).toBe("sched-medium-t10-high");

    for (let t = 1; t <= 9; t++) expect(resolveScheduledEffort(sched, t)).toBe("medium");
    for (let t = 10; t <= 20; t++) expect(resolveScheduledEffort(sched, t)).toBe("high");

    const multi = parseEffortSchedule(" low > medium@6 > high@12 ");
    expect(multi).toEqual({
      initial: "low",
      steps: [
        { fromTurn: 6, effort: "medium" },
        { fromTurn: 12, effort: "high" },
      ],
    });
    expect(formatEffortSchedule(multi)).toBe("low>medium@6>high@12");
    expect(effortScheduleSlug(multi)).toBe("sched-low-t6-medium-t12-high");
    expect(resolveScheduledEffort(multi, 1)).toBe("low");
    expect(resolveScheduledEffort(multi, 5)).toBe("low");
    expect(resolveScheduledEffort(multi, 6)).toBe("medium");
    expect(resolveScheduledEffort(multi, 11)).toBe("medium");
    expect(resolveScheduledEffort(multi, 12)).toBe("high");
    expect(resolveScheduledEffort(multi, 20)).toBe("high");

    // Step-down schedules and extreme levels work too.
    const down = parseEffortSchedule("xhigh>none@4");
    expect(resolveScheduledEffort(down, 3)).toBe("xhigh");
    expect(resolveScheduledEffort(down, 4)).toBe("none");
  });

  it("rejects malformed, redundant, or non-increasing schedules", () => {
    for (const bad of [
      "",
      "   ",
      "medium",
      "medium>",
      ">high@10",
      "ultra>high@10",
      "medium>ultra@10",
      "medium>high",
      "medium>high@0",
      "medium>high@1",
      "medium>high@-2",
      "medium>high@10.5",
      "medium>high@abc",
      "medium>medium@10",
      "low>medium@10>high@10",
      "low>medium@12>high@8",
      "medium>high@10@12",
    ]) {
      expect(() => parseEffortSchedule(bad), `expected "${bad}" to throw`).toThrow();
    }

    expect(() => normalizeEffortSchedule({ initial: "medium", steps: [] })).toThrow(/at least one/);
    expect(() => normalizeEffortSchedule({ initial: "medium", steps: [{ fromTurn: 1, effort: "high" }] })).toThrow(/>= 2/);
    expect(() => normalizeEffortSchedule({ initial: "medium", steps: [{ fromTurn: 10, effort: "medium" }] })).toThrow(/redundant/);
  });

  it("parses bench guesser specs with schedules while keeping core parseGuesserSpec fixed-only", () => {
    expect(parseBenchGuesserSpec(NEON)).toEqual({ model: NEON });
    expect(parseBenchGuesserSpec(ARM_MED)).toEqual({ model: NEON, effort: "medium" });
    expect(parseBenchGuesserSpec(ARM_SCHED)).toEqual({
      model: NEON,
      effortSchedule: { initial: "medium", steps: [{ fromTurn: 10, effort: "high" }] },
    });
    expect(formatBenchGuesserSpec(parseBenchGuesserSpec(ARM_SCHED))).toBe(ARM_SCHED);
    expect(EFFORT_EXPERIMENT_ARMS).toEqual([ARM_MED, ARM_HIGH, ARM_SCHED]);

    // Fixed-only parseGuesserSpec (used by answerers / core) rejects schedules.
    expect(() => parseGuesserSpec(ARM_SCHED)).toThrow(/invalid reasoning effort/);
    // Invalid fixed specs still rejected by bench parser too.
    expect(() => parseBenchGuesserSpec("openai/gpt-6.2-sol@high@low")).toThrow(/invalid reasoning effort/);
    expect(() => parseBenchGuesserSpec("@medium>high@10")).toThrow(/missing model/);
  });
});

describe("LlmGuesser per-turn effort scheduling", () => {
  it("applies medium on turns 1-9 and high on turns 10+, including nudges and malformed retries on the same turn", async () => {
    const scriptedResponses: ChatResponse[] = [];
    // Turns 1..8: clean questions
    for (let t = 1; t <= 8; t++) {
      scriptedResponses.push(reply(null, [toolCall("ask_question", { question: `Q${t}?` })]));
    }
    // Turn 9: one text nudge, then valid question (both must use "medium")
    scriptedResponses.push(reply("Thinking aloud without calling a tool."));
    scriptedResponses.push(reply(null, [toolCall("ask_question", { question: "Q9?" })]));
    // Turn 10: malformed tool call, then valid question (both must use "high")
    scriptedResponses.push(
      reply(null, [{ id: "bad_10", type: "function", function: { name: "ask_question", arguments: "{}" } }]),
    );
    scriptedResponses.push(reply(null, [toolCall("ask_question", { question: "Q10?" })]));
    // Turns 11..12: question then guess (both must use "high")
    scriptedResponses.push(reply(null, [toolCall("ask_question", { question: "Q11?" })]));
    scriptedResponses.push(reply(null, [toolCall("make_guess", { guess: "Paris" })]));

    const client = new ScriptedClient(scriptedResponses);
    const guesser = new LlmGuesser(client, NEON, undefined, undefined, 20, "medium>high@10");

    let input = "Start.";
    for (let t = 1; t <= 12; t++) {
      await guesser.next(input);
      input = "Yes.";
    }

    // 8 calls (T1..8) + 2 calls (T9 nudge + T9 valid) + 2 calls (T10 retry + T10 valid) + 2 calls (T11, T12) = 14 calls
    expect(client.requests).toHaveLength(14);
    const efforts = client.requests.map((r) => r.reasoningEffort);
    expect(efforts.slice(0, 10)).toEqual(Array(10).fill("medium")); // T1..T8 (8) + T9 nudge+valid (2)
    expect(efforts.slice(10)).toEqual(Array(4).fill("high")); // T10 retry+valid (2) + T11 (1) + T12 (1)
    expect(guesser.calls.map((c) => [c.turn, c.kind])).toEqual([
      [1, "turn"],
      [2, "turn"],
      [3, "turn"],
      [4, "turn"],
      [5, "turn"],
      [6, "turn"],
      [7, "turn"],
      [8, "turn"],
      [9, "turn"],
      [9, "nudge"],
      [10, "turn"],
      [10, "retry"],
      [11, "turn"],
      [12, "turn"],
    ]);
  });

  it("accepts a structured EffortSchedule and rejects combining fixed effort with a schedule", async () => {
    const schedule: EffortSchedule = {
      initial: "low",
      steps: [
        { fromTurn: 3, effort: "medium" },
        { fromTurn: 5, effort: "high" },
      ],
    };
    const client = new ScriptedClient(
      Array.from({ length: 6 }, (_, i) => reply(null, [toolCall("ask_question", { question: `Q${i + 1}?` })])),
    );
    const g = new LlmGuesser(client, NEON, undefined, undefined, 20, schedule);
    for (let t = 1; t <= 6; t++) await g.next(t === 1 ? "Start." : "No.");
    expect(client.requests.map((r) => r.reasoningEffort)).toEqual(["low", "low", "medium", "medium", "high", "high"]);

    expect(() => new LlmGuesser(client, NEON, undefined, "medium", 20, "medium>high@10")).toThrow(/both/);
  });

  it("keeps fixed-effort and bare LlmGuesser requests unchanged", async () => {
    const fixedClient = new ScriptedClient([
      reply(null, [toolCall("ask_question", { question: "Q1?" })]),
      reply(null, [toolCall("make_guess", { guess: "Paris" })]),
    ]);
    const fixed = new LlmGuesser(fixedClient, NEON, undefined, "medium");
    await fixed.next("Start.");
    await fixed.next("Yes.");
    expect(fixedClient.requests.map((r) => r.reasoningEffort)).toEqual(["medium", "medium"]);

    const bareClient = new ScriptedClient([reply(null, [toolCall("make_guess", { guess: "Paris" })])]);
    const bare = new LlmGuesser(bareClient, NEON);
    await bare.next("Start.");
    expect("reasoningEffort" in bareClient.requests[0]!).toBe(false);
  });
});

describe("schedule result identity, disk isolation, and resumability", () => {
  it("keeps bare and fixed-effort gameIds byte-for-byte unchanged and produces distinct safe schedule ids", () => {
    expect(gameId(NEON, "paris", 1)).toBe("google-gemini-4-neon__paris__t1");
    expect(gameId(NEON, "paris", 1, undefined)).toBe("google-gemini-4-neon__paris__t1");
    expect(gameId(NEON, "paris", 1, "medium")).toBe("google-gemini-4-neon--medium__paris__t1");
    expect(gameId(NEON, "paris", 1, "high")).toBe("google-gemini-4-neon--high__paris__t1");

    const sched10 = gameId(NEON, "paris", 1, undefined, "medium>high@10");
    const sched10Struct = gameId(NEON, "paris", 1, undefined, {
      initial: "medium",
      steps: [{ fromTurn: 10, effort: "high" }],
    });
    const sched8 = gameId(NEON, "paris", 1, undefined, "medium>high@8");
    const multi = gameId(NEON, "paris", 1, undefined, "low>medium@6>high@12");

    expect(sched10).toBe("google-gemini-4-neon--sched-medium-t10-high__paris__t1");
    expect(sched10Struct).toBe(sched10);
    expect(sched8).toBe("google-gemini-4-neon--sched-medium-t8-high__paris__t1");
    expect(multi).toBe("google-gemini-4-neon--sched-low-t6-medium-t12-high__paris__t1");

    expect(new Set([gameId(NEON, "paris", 1), gameId(NEON, "paris", 1, "medium"), gameId(NEON, "paris", 1, "high"), sched10, sched8, multi]).size).toBe(6);
    // Safe path segment (no ">" or "@").
    expect(() => validatePathSegment("gameId", sched10)).not.toThrow();
    expect(() => validatePathSegment("gameId", multi)).not.toThrow();
    expect(() => gameId(NEON, "paris", 1, "medium", "medium>high@10")).toThrow(/both/);
  });

  it("isolates scheduled games from fixed efforts on disk, persists guesserEffortSchedule, and resumes cleanly", async () => {
    const dir = makeTempDir();
    const target: StoredTarget = {
      id: "paris",
      title: "Paris",
      category: "place",
      revid: 1,
      redirects: [],
      private: false,
    };
    const pathOf = (_t: StoredTarget, run: string, id: string) => join(dir, run, `${id}.json`);
    const article = "# Paris\n\nParis is the capital of France in Europe.\n";

    // Track reasoningEffort sent per game (3 games × 3 turns each so schedule "medium>high@3" switches on turn 3).
    const guesserEffortsSeen: Array<ReasoningEffort | undefined> = [];
    const answererEffortsSeen: Array<ReasoningEffort | undefined> = [];
    let turnInGame = 0;
    const chat: ChatClient = {
      async chat(req: ChatRequest): Promise<ChatResponse> {
        if (req.model === NEON) {
          guesserEffortsSeen.push(req.reasoningEffort);
          turnInGame++;
          if (turnInGame < 3) {
            return {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [toolCall("ask_question", { question: `Question ${turnInGame}?` })],
              },
              finishReason: "tool_calls",
              usage: { ...emptyUsage(), calls: 1, promptTokens: 200, completionTokens: 40, cost: req.reasoningEffort === "high" ? 0.009 : 0.005 },
            };
          }
          turnInGame = 0;
          return {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [toolCall("make_guess", { guess: "Paris" })],
            },
            finishReason: "tool_calls",
            usage: { ...emptyUsage(), calls: 1, promptTokens: 260, completionTokens: 50, cost: req.reasoningEffort === "high" ? 0.009 : 0.005 },
          };
        }
        answererEffortsSeen.push(req.reasoningEffort);
        return {
          message: { role: "assistant", content: "Yes\nParis is in Europe [L1]." },
          finishReason: "stop",
          usage: { ...emptyUsage(), calls: 1, promptTokens: 100, completionTokens: 15, cost: 0.002 },
        };
      },
    };

    const jobs: Job[] = [
      { target, guesser: NEON, effort: "medium", trial: 1 },
      { target, guesser: NEON, effort: "high", trial: 1 },
      { target, guesser: NEON, effortSchedule: "medium>high@3", trial: 1 },
    ];

    const out = await runJobs({
      run: "exp-1",
      jobs,
      budget: 10,
      concurrency: 1,
      chat,
      jev: fakeJev,
      log: () => {},
      loadArticle: () => article,
      resultPath: pathOf,
    });

    expect(out.results).toHaveLength(3);
    // Game 1 (medium): 3× medium; Game 2 (high): 3× high; Game 3 (medium>high@3): medium, medium, high.
    expect(guesserEffortsSeen).toEqual(["medium", "medium", "medium", "high", "high", "high", "medium", "medium", "high"]);
    expect(answererEffortsSeen.every((e) => e === "low")).toBe(true);

    const medFile = pathOf(target, "exp-1", jobGameId(jobs[0]!));
    const highFile = pathOf(target, "exp-1", jobGameId(jobs[1]!));
    const schedFile = pathOf(target, "exp-1", jobGameId(jobs[2]!));
    expect(existsSync(medFile)).toBe(true);
    expect(existsSync(highFile)).toBe(true);
    expect(existsSync(schedFile)).toBe(true);

    const medSaved = JSON.parse(readFileSync(medFile, "utf8")) as GameResult;
    const highSaved = JSON.parse(readFileSync(highFile, "utf8")) as GameResult;
    const schedSaved = JSON.parse(readFileSync(schedFile, "utf8")) as GameResult;

    // Fixed-effort JSONs have no guesserEffortSchedule key at all.
    expect(medSaved.guesserEffort).toBe("medium");
    expect("guesserEffortSchedule" in medSaved).toBe(false);
    expect(highSaved.guesserEffort).toBe("high");
    expect("guesserEffortSchedule" in highSaved).toBe(false);

    // Scheduled JSON persists guesserEffortSchedule and 0138 guesserCalls without setting fixed guesserEffort.
    expect("guesserEffort" in schedSaved).toBe(false);
    expect(schedSaved.guesserEffortSchedule).toBe("medium>high@3");
    expect(schedSaved.guesserCalls?.map((c) => [c.turn, c.cost])).toEqual([
      [1, 0.005],
      [2, 0.005],
      [3, 0.009],
    ]);

    // Resume: all 3 completed jobs are skipped; a new schedule and an errored schedule are pending.
    const erroredJob: Job = { target, guesser: NEON, effortSchedule: "low>high@5", trial: 1 };
    writeJson(
      pathOf(target, "exp-1", jobGameId(erroredJob)),
      makeSyntheticGame({
        targetId: "paris",
        effortSchedule: "low>high@5",
        outcome: "error",
        turnsUsed: 1,
        guesserCost: 0.003,
      }),
    );
    const newJob: Job = { target, guesser: NEON, effortSchedule: "medium>high@10", trial: 1 };
    const remaining = pendingJobs("exp-1", [...jobs, erroredJob, newJob], pathOf);
    expect(remaining.map(jobGameId)).toEqual([jobGameId(erroredJob), jobGameId(newJob)]);

    // Leaderboard and compareRuns keep fixed and scheduled arms distinct.
    const rows = leaderboard([medSaved, highSaved, schedSaved]);
    expect(rows.map((r) => formatGuesserKey(r.guesser, r.effort, r.effortSchedule)).sort()).toEqual([
      `${NEON}@high`,
      `${NEON}@medium`,
      `${NEON}@medium>high@3`,
    ]);
    const cmp = compareRuns([medSaved, schedSaved], [medSaved, schedSaved]);
    expect(cmp.sharedPairs).toBe(2);
    expect(cmp.rows.map((r) => formatGuesserKey(r.guesser, r.effort, r.effortSchedule)).sort()).toEqual([
      `${NEON}@medium`,
      `${NEON}@medium>high@3`,
    ]);
  });
});

describe("paired effort report", () => {
  it("reports per-target wins/turns/cost, arm summaries, schedule phases, and per-turn costs from guesserCalls", () => {
    const buildCalls = (turns: number, costForTurn: (t: number) => number, reasoningForTurn?: (t: number) => number): GuesserCall[] =>
      Array.from({ length: turns }, (_, i) =>
        makeCall(i + 1, costForTurn(i + 1), {
          ...(reasoningForTurn ? { reasoningTokens: reasoningForTurn(i + 1) } : {}),
        }),
      );

    // Target 1 ("paris"): all 3 win (medium 12t, high 11t, sched 11t with nudge on T10)
    const parisMedCalls = buildCalls(12, () => 0.005, () => 400);
    const parisHighCalls = buildCalls(11, () => 0.009, () => 900);
    const parisSchedCalls = [
      ...buildCalls(9, () => 0.005, () => 400),
      makeCall(10, 0.004, { kind: "turn", reasoningTokens: 400 }),
      makeCall(10, 0.005, { kind: "nudge", reasoningTokens: 500 }),
      makeCall(11, 0.009, { kind: "turn", reasoningTokens: 900 }),
    ];

    // Target 2 ("tokyo"): medium loses (20t), high wins (14t), sched wins (15t)
    const tokyoMedCalls = buildCalls(20, () => 0.005, () => 400);
    const tokyoHighCalls = buildCalls(14, () => 0.009, () => 900);
    const tokyoSchedCalls = buildCalls(15, (t) => (t < 10 ? 0.005 : 0.009), (t) => (t < 10 ? 400 : 900));

    // Partial target ("rome"): only medium played -> must be excluded from paired stats.
    // Errored game on "paris" trial 2 -> must be excluded and counted.
    const results: GameResult[] = [
      makeSyntheticGame({ targetId: "paris", effort: "medium", outcome: "won", turnsUsed: 12, guesserCost: 0.06, answererCost: 0.03, guesserCalls: parisMedCalls }),
      makeSyntheticGame({ targetId: "paris", effort: "high", outcome: "won", turnsUsed: 11, guesserCost: 0.099, answererCost: 0.028, guesserCalls: parisHighCalls }),
      makeSyntheticGame({ targetId: "paris", effortSchedule: "medium>high@10", outcome: "won", turnsUsed: 11, guesserCost: 0.063, answererCost: 0.028, guesserCalls: parisSchedCalls }),
      makeSyntheticGame({ targetId: "tokyo", effort: "medium", outcome: "lost", turnsUsed: 20, guesserCost: 0.1, answererCost: 0.05, guesserCalls: tokyoMedCalls }),
      makeSyntheticGame({ targetId: "tokyo", effort: "high", outcome: "won", turnsUsed: 14, guesserCost: 0.126, answererCost: 0.035, guesserCalls: tokyoHighCalls }),
      makeSyntheticGame({ targetId: "tokyo", effortSchedule: "medium>high@10", outcome: "won", turnsUsed: 15, guesserCost: 0.099, answererCost: 0.038, guesserCalls: tokyoSchedCalls }),
      makeSyntheticGame({ targetId: "rome", effort: "medium", outcome: "won", turnsUsed: 10, guesserCost: 0.05 }),
      makeSyntheticGame({ targetId: "paris", effortSchedule: "medium>high@10", outcome: "error", turnsUsed: 2, guesserCost: 0.01, trial: 2 }),
    ];

    const report = pairedEffortReport(results, [ARM_MED, ARM_HIGH, ARM_SCHED]);
    expect(report.pairedTargets).toBe(2);
    expect(report.skippedPartialTargets).toBe(1);
    expect(report.errorsExcluded).toBe(1);
    expect(report.targets.map((t) => t.targetId)).toEqual(["paris", "tokyo"]);

    // Arm summaries: medium 1/2 wins, high 2/2 wins, sched 2/2 wins at lower cost than high.
    const byArm = Object.fromEntries(report.summaries.map((s) => [s.arm, s]));
    expect(byArm[ARM_MED]).toMatchObject({ wins: 1, games: 2, winRate: 0.5, gamesWithTelemetry: 2 });
    expect(byArm[ARM_MED]!.avgTurns).toBeCloseTo((12 + 21) / 2);
    expect(byArm[ARM_HIGH]).toMatchObject({ wins: 2, games: 2, winRate: 1, gamesWithTelemetry: 2 });
    expect(byArm[ARM_HIGH]!.avgTurns).toBeCloseTo((11 + 14) / 2);
    expect(byArm[ARM_SCHED]).toMatchObject({ wins: 2, games: 2, winRate: 1, gamesWithTelemetry: 2 });
    expect(byArm[ARM_SCHED]!.guesserCostPerGame).toBeCloseTo((0.063 + 0.099) / 2);
    expect(byArm[ARM_SCHED]!.guesserCostPerGame).toBeLessThan(byArm[ARM_HIGH]!.guesserCostPerGame);

    // Per-turn cost at turn 10 sums turn + nudge for parisSched (0.004 + 0.005 = 0.009) and averages with tokyoSched (0.009).
    const t10 = report.perTurn.find((r) => r.turn === 10)!;
    expect(t10.byArm[ARM_MED]!.meanTurnCost).toBeCloseTo(0.005);
    expect(t10.byArm[ARM_HIGH]!.meanTurnCost).toBeCloseTo(0.009);
    expect(t10.byArm[ARM_SCHED]!.meanTurnCost).toBeCloseTo(0.009);
    expect(t10.byArm[ARM_SCHED]!.meanCalls).toBeCloseTo(1.5); // 2 calls on paris (turn + nudge), 1 on tokyo
    expect(t10.byArm[ARM_SCHED]!.meanCumulativeCost).toBeCloseTo(9 * 0.005 + 0.009);
    expect(t10.byArm[ARM_SCHED]!.meanReasoningTokens).toBeCloseTo(900);

    // Schedule phase breakdown: turns 1-9 vs turns 10+.
    expect(report.phases.map((p) => p.label)).toEqual(["turns 1-9", "turns 10+"]);
    expect(report.phases[0]!.byArm[ARM_SCHED]!.meanTurnCost).toBeCloseTo(0.005);
    expect(report.phases[1]!.byArm[ARM_SCHED]!.meanTurnCost).toBeCloseTo(0.009);

    const formatted = formatPairedEffortReport(report).join("\n");
    expect(formatted).toContain("paired effort report: 2 shared target(s) across 3 arm(s) (6 scored games)");
    expect(formatted).toContain("1 partial target(s) excluded, 1 errored game(s) excluded");
    expect(formatted).toContain("paris");
    expect(formatted).toContain("tokyo");
    expect(formatted).not.toContain("rome");
    expect(formatted).toContain("turns 1-9");
    expect(formatted).toContain("turns 10+");
    expect(formatted).toContain("T10");
  });

  it("merges primary and baseline runs (preferring primary) and degrades cleanly when baseline lacks guesserCalls", () => {
    const baseline = [
      makeSyntheticGame({ targetId: "paris", effort: "medium", outcome: "won", turnsUsed: 14, guesserCost: 0.07 }),
      makeSyntheticGame({ targetId: "paris", effort: "high", outcome: "won", turnsUsed: 12, guesserCost: 0.11 }),
    ];
    const primary = [
      makeSyntheticGame({
        targetId: "paris",
        effortSchedule: "medium>high@10",
        outcome: "won",
        turnsUsed: 12,
        guesserCost: 0.072,
        guesserCalls: Array.from({ length: 12 }, (_, i) => makeCall(i + 1, i + 1 < 10 ? 0.005 : 0.009)),
      }),
    ];

    const merged = mergeResultsPreferPrimary(primary, baseline);
    const report = pairedEffortReport(merged, [ARM_MED, ARM_HIGH, ARM_SCHED]);
    expect(report.pairedTargets).toBe(1);
    expect(report.summaries.find((s) => s.arm === ARM_MED)!.gamesWithTelemetry).toBe(0);
    expect(report.summaries.find((s) => s.arm === ARM_SCHED)!.gamesWithTelemetry).toBe(1);
    const t1 = report.perTurn.find((r) => r.turn === 1)!;
    expect(t1.byArm[ARM_MED]).toBeUndefined();
    expect(t1.byArm[ARM_SCHED]!.meanTurnCost).toBeCloseTo(0.005);

    const lines: string[] = [];
    const fakeStore = {
      loadResults: (run: string) => (run === "exp" ? primary : run === "full-1" ? baseline : []),
    } as unknown as BenchStore;
    const cliReport = comparePaired(
      { run: "exp", baseline: "full-1", arms: `${ARM_MED},${ARM_HIGH},${ARM_SCHED}` },
      fakeStore,
      (l) => lines.push(l),
    );
    expect(cliReport.pairedTargets).toBe(1);
    expect(lines.join("\n")).toContain("0/1");
    expect(lines.join("\n")).toContain("1/1");
  });
});

describe("dry-run job listing and Season 4 cost estimation", () => {
  it("estimates scheduled arm cost from per-turn cost by effort using raw results (with and without guesserCalls)", () => {
    // Medium: $0.005/turn over 14 turns ($0.070 guesser, $0.028 answerer -> $0.002/turn other)
    // High:   $0.010/turn over 16 turns ($0.160 guesser, $0.032 answerer -> $0.002/turn other)
    const rawBaseline = costBaselineFromResults(
      [
        makeSyntheticGame({
          targetId: "t1",
          effort: "medium",
          turnsUsed: 14,
          guesserCost: 0.07,
          answererCost: 0.028,
        }),
        makeSyntheticGame({
          targetId: "t1",
          effort: "high",
          turnsUsed: 16,
          guesserCost: 0.16,
          answererCost: 0.032,
        }),
      ],
      "synthetic raw",
    );

    const est = estimateArmCost(parseBenchGuesserSpec(ARM_SCHED), 10, rawBaseline);
    // Samples are [14, 16]:
    //   T=14 -> 9*0.005 + 5*0.010 = 0.095 guesser
    //   T=16 -> 9*0.005 + 7*0.010 = 0.115 guesser
    //   Mean guesser = 0.105, mean turns = 15, mean other = 15 * (0.0281/14 and 0.0321/16)
    expect(est.expectedTurns).toBeCloseTo(15, 6);
    expect(est.guesserCostPerGame).toBeCloseTo(0.105, 6);
    expect(est.usedPerTurnTelemetry).toBe(false);
    expect(est.totalBilled).toBeCloseTo(est.totalCostPerGame! * 10, 6);

    // When raw results include 0138 guesserCalls with escalating per-turn costs, the estimator uses them!
    const withTelemetry = costBaselineFromResults(
      [
        makeSyntheticGame({
          targetId: "t1",
          effort: "medium",
          turnsUsed: 12,
          guesserCost: 0.06,
          answererCost: 0.024,
          guesserCalls: Array.from({ length: 12 }, (_, i) => makeCall(i + 1, i < 9 ? 0.004 : 0.008)),
        }),
        makeSyntheticGame({
          targetId: "t1",
          effort: "high",
          turnsUsed: 12,
          guesserCost: 0.12,
          answererCost: 0.024,
          guesserCalls: Array.from({ length: 12 }, (_, i) => makeCall(i + 1, i < 9 ? 0.008 : 0.016)),
        }),
      ],
      "synthetic telemetry",
    );
    const teleEst = estimateArmCost(parseBenchGuesserSpec(ARM_SCHED), 1, withTelemetry);
    // Turns 1-9 at medium's per-turn cost (0.004) + turns 10-12 at high's per-turn cost (0.016) = 0.036 + 0.048 = 0.084
    expect(teleEst.usedPerTurnTelemetry).toBe(true);
    expect(teleEst.guesserCostPerGame).toBeCloseTo(0.084, 6);
  });

  it("loads committed Season 4 Neon baseline and prints jobs and cost estimate in --dry-run with zero API keys or network", async () => {
    const dir = makeTempDir();
    const store = resolveBenchStore();
    const baseline = loadCostBaseline(store, "full-1");
    expect(baseline.profiles.has(ARM_MED)).toBe(true);
    expect(baseline.profiles.has(ARM_HIGH)).toBe(true);

    const targets: StoredTarget[] = [
      { id: "alpha", title: "Alpha", category: "place", revid: 1, redirects: [], private: false },
      { id: "beta", title: "Beta", category: "animal", revid: 1, redirects: [], private: false },
    ];
    const pathOf = (_t: StoredTarget, run: string, id: string) => join(dir, run, `${id}.json`);
    // Mark 1 of the 6 jobs already done so --dry-run demonstrates resume awareness.
    writeJson(
      pathOf(targets[0]!, "neon-sched-exp", gameId(NEON, "alpha", 1, "medium")),
      makeSyntheticGame({ targetId: "alpha", effort: "medium", outcome: "won", turnsUsed: 14, guesserCost: 0.07 }),
    );

    const logs: string[] = [];
    let ranJobs = false;
    const res = await runBench(
      {
        run: "neon-sched-exp",
        guessers: EFFORT_EXPERIMENT_ARMS.join(","),
        trials: 1,
        budget: 2,
        concurrency: 2,
        dryRun: true,
      },
      {
        loadTargets: () => targets,
        env: {}, // No OPENROUTER_API_KEY, no JEV_API_KEY
        log: (l) => logs.push(l),
        resultPath: pathOf,
        runJobs: async () => {
          ranJobs = true;
          return { spent: 0, results: [], stoppedForBudget: false };
        },
      },
    );

    expect(ranJobs).toBe(false);
    expect(res.spent).toBe(0);
    expect(res.dryRun?.totalJobs).toBe(6);
    expect(res.dryRun?.pendingJobs).toHaveLength(5);
    expect(res.dryRun?.estimate.totalBilled).toBeGreaterThan(0.5);
    expect(res.dryRun?.estimate.totalBilled).toBeLessThan(1.5);

    const out = logs.join("\n");
    expect(out).toContain("dry run: run neon-sched-exp, 5/6 pending game(s) (1 already done)");
    expect(out).toContain("google-gemini-4-neon--sched-medium-t10-high__alpha__t1");
    expect(out).toContain("google-gemini-4-neon--sched-medium-t10-high__beta__t1");
    expect(out).not.toContain("google-gemini-4-neon--medium__alpha__t1");
    expect(out).toContain("cost estimate");
    expect(out).toContain("within --budget $2");

    // Verify CLI flag parsing for --dry-run, --baseline, --paired, --arms.
    const runParsed = parseBenchArgs([
      "run",
      "--run",
      "neon-sched-exp",
      "--guessers",
      EFFORT_EXPERIMENT_ARMS.join(","),
      "--trials",
      "1",
      "--baseline",
      "full-1",
      "--dry-run",
    ]);
    expect(runParsed.values["dry-run"]).toBe(true);
    expect(runParsed.values.baseline).toBe("full-1");

    const cmpParsed = parseBenchArgs([
      "compare",
      "--paired",
      "--run",
      "neon-sched-exp",
      "--baseline",
      "full-1",
      "--arms",
      EFFORT_EXPERIMENT_ARMS.join(","),
    ]);
    expect(cmpParsed.values.paired).toBe(true);
    expect(cmpParsed.values.run).toBe("neon-sched-exp");
    expect(cmpParsed.values.baseline).toBe("full-1");
    expect(cmpParsed.values.arms).toBe(EFFORT_EXPERIMENT_ARMS.join(","));

    // Reject schedules on --answerer even in --dry-run.
    await expect(
      runBench(
        {
          run: "bad-ans",
          guessers: ARM_SCHED,
          answerer: "anthropic/claude-opus-5.5@low>high@10",
          trials: 1,
          budget: 0,
          concurrency: 1,
          dryRun: true,
        },
        { loadTargets: () => targets, env: {}, log: () => {} },
      ),
    ).rejects.toThrow(/invalid reasoning effort/);

    // Unknown effort profile degrades gracefully in estimateRunCost.
    const unknownEst = estimateRunCost(
      [{ target: targets[0]!, guesser: "vendor/unknown-model", effortSchedule: "low>high@10", trial: 1 }],
      baseline,
    );
    expect(unknownEst.unknownArms).toBe(1);
    expect(unknownEst.arms[0]!.missingEfforts).toEqual(["low", "high"]);
  });
});
