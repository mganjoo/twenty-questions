import { describe, expect, it } from "vitest";
import {
  driftWarnings,
  estimateBudget,
  parseRepeatsArgs,
  planJobs,
  runRepeats,
  scorePairs,
  selectSplits,
} from "../src/bench/repeats";
import { runRepeatsCommand } from "../src/bench/cli";
import { ANSWERER } from "../src/bench/config";
import type { runJobs } from "../src/bench/runner";
import type { BenchStore, StoredTarget } from "../src/bench/store";
import type { ReasoningEffort } from "../src/engine/chat";
import type { TypeSafeJev } from "../src/engine/jev";
import { emptyUsage, type GameResult } from "../src/engine/types";

const A = "lab/alpha@high";
const B = "lab/beta@high";
const C = "lab/gamma@medium";
const ARMS = [A, B, C];

function game(arm: string, target: string, outcome: GameResult["outcome"], trial = 1, cost = 0.1): GameResult & { private: boolean } {
  const [guesser, effort] = arm.split("@") as [string, ReasoningEffort];
  return {
    id: `${guesser.replace("/", "-")}--${effort}__${target}__t${trial}`,
    target: { id: target, title: target, category: "place", revid: 1 },
    guesser,
    guesserEffort: effort,
    answerer: ANSWERER,
    revealCategory: true,
    outcome,
    turnsUsed: 10,
    events: [],
    usage: { guesser: { ...emptyUsage(), cost }, answerer: emptyUsage(), judge: emptyUsage() },
    durationMs: 1,
    startedAt: "2026-01-02T00:00:00.000Z",
    private: true,
  };
}

const target = (id: string, revid = 1): StoredTarget => ({ id, title: id, category: "place", redirects: [], revid, private: true });

// t-ab splits the first two arms, t-c only the third, t-same nobody.
const source = [
  game(A, "t-c", "won"),
  game(B, "t-c", "won"),
  game(C, "t-c", "forfeit"),
  game(A, "t-ab", "won", 1, 0.2),
  game(B, "t-ab", "lost", 1, 0.4),
  game(C, "t-ab", "won"),
  game(A, "t-same", "lost", 1, 9),
  game(B, "t-same", "lost", 1, 9),
  game(C, "t-same", "error"),
];

describe("selectSplits", () => {
  it("keeps targets where arms disagreed, first-pair splits first", () => {
    const splits = selectSplits(source, ARMS);
    expect(splits.map((s) => [s.targetId, s.priority])).toEqual([
      ["t-ab", true],
      ["t-c", false],
    ]);
    expect(splits[0]!.won).toEqual({ [A]: true, [B]: false, [C]: true });
  });

  it("ignores errored games and later trials", () => {
    const games = [game(A, "x", "error", 1), game(A, "x", "won", 2), game(B, "x", "won"), game(B, "x", "lost", 2)];
    expect(selectSplits(games, [A, B])).toEqual([]);
  });
});

describe("planJobs", () => {
  it("numbers trials after every existing game, errored ones included", () => {
    const existing = [...source, game(A, "t-ab", "won", 2), game(B, "t-ab", "error", 3)];
    const jobs = planJobs(selectSplits(source, ARMS), ARMS, existing, 2);
    const trials = (arm: string) => jobs.filter((j) => j.arm === arm && j.targetId === "t-ab").map((j) => j.trial);
    expect(trials(A)).toEqual([3, 4]);
    expect(trials(B)).toEqual([4, 5]);
    expect(trials(C)).toEqual([2, 3]);
    const used = new Set(existing.map((g) => `${g.guesser}@${g.guesserEffort}|${g.target.id}|${g.id.split("__t")[1]}`));
    expect(jobs.filter((j) => used.has(`${j.arm}|${j.targetId}|${j.trial}`))).toEqual([]);
    expect(jobs).toHaveLength(12);
    // Priority targets get all their rounds before the rest.
    expect(jobs.slice(0, 6).every((j) => j.targetId === "t-ab")).toBe(true);
  });
});

describe("estimateBudget", () => {
  it("prices each arm from its past games on the selected targets", () => {
    const jobs = planJobs(selectSplits(source, ARMS), ARMS, source, 3);
    const budget = estimateBudget(jobs, source, [...ARMS, "lab/new@low"]);
    expect(budget[0]).toMatchObject({ arm: A, games: 6 });
    expect(budget[0]!.perGame).toBeCloseTo(0.15);
    expect(budget[1]!.total).toBeCloseTo(6 * 0.25);
    expect(budget[3]).toEqual({ arm: "lab/new@low", games: 0, perGame: null, total: null });
  });
});

describe("scorePairs", () => {
  it("pairs repeats by order and reports the difference with an exact McNemar p", () => {
    const games = [2, 3, 4, 5, 6].flatMap((t) => [game(A, "x", "won", t), game(B, "x", "lost", t + 1)]);
    games.push(game(B, "x", "error", 9), game(A, "y", "lost", 2), game(B, "y", "lost", 2));
    const [s] = scorePairs(games, [A, B]);
    expect(s).toMatchObject({ targets: 2, pairs: 6, aOnly: 5, bOnly: 0 });
    expect(s!.diff).toBeCloseTo(5 / 6);
    expect(s!.p).toBeCloseTo(2 * 0.5 ** 5);
  });

  it("gives p=1 when nothing is discordant and skips pairs with no games", () => {
    const scores = scorePairs([game(A, "x", "won"), game(B, "x", "won")], ARMS);
    expect(scores).toHaveLength(1);
    expect(scores[0]).toMatchObject({ diff: 0, p: 1 });
  });
});

describe("driftWarnings", () => {
  it("is quiet when nothing changed", () => {
    expect(driftWarnings([game(A, "x", "won")], [target("x")], () => [])).toEqual([]);
  });

  it("flags a different answerer, rules, article and newer prompt commits", () => {
    const old = { ...game(A, "x", "won"), answerer: "lab/old", maxTurns: 30, revealCategory: false };
    const warnings = driftWarnings([old, game(A, "gone", "won")], [target("x", 2)], (since) => {
      expect(since).toBe("2026-01-02T00:00:00.000Z");
      return ["abc123 Change the prompt"];
    }).join("\n");
    for (const part of ["answerer differs", "lab/old", "maxTurns differs", "revealCategory differs", "not in the current target list: gone", "revision differs from the original games: x", "abc123"])
      expect(warnings).toContain(part);
  });

  it("warns when history can't be read", () => {
    const warnings = driftWarnings([game(A, "x", "won")], [target("x")], () => {
      throw new Error("no git");
    });
    expect(warnings).toEqual(["could not read git history to check for prompt changes"]);
  });
});

describe("repeats command", () => {
  const store = (runs: Record<string, ReturnType<typeof game>[]>) =>
    ({
      loadResults: (run: string) => runs[run] ?? [],
      runMetaPath: (run: string) => `/nonexistent/${run}.meta.json`,
      loadTargets: () => ["t-ab", "t-c", "t-same"].map((id) => target(id)),
    }) as unknown as BenchStore;

  it("prints a plan with budget and warnings, leaving out repeats already played", () => {
    const lines: string[] = [];
    const args = parseRepeatsArgs(["--arms", ARMS.join(","), "--repeats", "2", "--dry-run"]);
    expect(args.into).toBe("full-1-repeats");
    runRepeats(args, {
      store: store({ "full-1": source, "full-1-repeats": [game(A, "t-ab", "won", 2)] }),
      commitsSince: () => ["abc123 Change the prompt"],
      log: (l) => lines.push(l),
    });
    const out = lines.join("\n");
    expect(out).toContain("2 disagreement targets (1 split");
    expect(out).toMatch(/lab\/alpha@high\s+t3\n/);
    expect(out).toContain("budget estimate");
    expect(out).toContain("warning: prompt/rules code changed");
    expect(out).not.toContain("t-same");
  });

  it("scores only the repeat run", () => {
    const lines: string[] = [];
    runRepeats(parseRepeatsArgs(["--arms", `${A},${B}`, "--score"]), {
      store: store({ "full-1": source, "full-1-repeats": [game(A, "t-ab", "won", 2), game(B, "t-ab", "lost", 2)] }),
      log: (l) => lines.push(l),
    });
    expect(lines.join("\n")).toContain("1 pairs on 1 targets");
  });

  it("--play runs exactly the missing planned jobs into --into with the budget", async () => {
    const calls: Parameters<typeof runJobs>[0][] = [];
    const runs = {
      "full-1": source,
      "full-1-repeats": [game(A, "t-ab", "won", 2), game(B, "t-ab", "error", 2)],
    };
    const args = parseRepeatsArgs(["--arms", `${A},${C}`, "--repeats", "2", "--play", "--budget", "7"]);
    await runRepeatsCommand(args, {
      store: store(runs),
      commitsSince: () => [],
      log: () => {},
      env: { OPENROUTER_API_KEY: "or-key" },
      factories: { openrouter: () => ({ chat: () => Promise.reject(new Error("no calls expected")) }) },
      jev: {} as TypeSafeJev,
      runJobs: async (o) => {
        calls.push(o);
        return { spent: 0, results: [], stoppedForBudget: false };
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ run: "full-1-repeats", budget: 7, concurrency: 4 });
    expect(calls[0]!.jobs.map((j) => [j.target.id, j.guesser, j.effort, j.trial])).toEqual([
      // A splits from C only on t-c; A's t-ab was won by both.
      ["t-c", "lab/alpha", "high", 2],
      ["t-c", "lab/gamma", "medium", 2],
      ["t-c", "lab/alpha", "high", 3],
      ["t-c", "lab/gamma", "medium", 3],
    ]);
  });

  it("rejects --play without a usable budget, or with --score", () => {
    expect(() => parseRepeatsArgs(["--play"])).toThrow(/--budget/);
    expect(() => parseRepeatsArgs(["--play", "--budget", "lots"])).toThrow(/positive/);
    expect(() => parseRepeatsArgs(["--play", "--budget", "5", "--score"])).toThrow(/score/);
  });

  it("rejects bad arguments", () => {
    expect(() => parseRepeatsArgs(["--into", "full-1"])).toThrow(/differ/);
    expect(() => parseRepeatsArgs(["--arms", A])).toThrow(/two/);
    expect(() => parseRepeatsArgs(["--repeats", "0"])).toThrow(/positive/);
  });
});
