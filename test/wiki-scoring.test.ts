import { describe, expect, it } from "vitest";
import type { ReasoningEffort } from "../src/engine/chat";
import { extractToMarkdown, firstParagraph } from "../src/engine/wiki";
import { formatGuesserKey, leaderboard, parseGuesserSpec, tCritical95 } from "../src/engine/scoring";
import { emptyUsage, type GameResult } from "../src/engine/types";

describe("extractToMarkdown", () => {
  const extract = [
    "Ibn Battuta (; 24 February 1304) was a traveller.",
    "",
    "== Early life ==",
    "Born in Tangier.",
    "=== Family ===",
    "Qadis.",
    "== References ==",
    "Some citation",
    "== Legacy ==",
    "Airport named after him.",
  ].join("\n");
  const md = extractToMarkdown("Ibn Battuta", 42, extract);

  it("keeps content sections as headings and drops reference sections", () => {
    expect(md).toContain("## Early life\nBorn in Tangier.\n### Family");
    expect(md).toContain("## Legacy");
    expect(md).not.toContain("Some citation");
  });

  it("pins the revision and cleans pronunciation leftovers", () => {
    expect(md).toContain("oldid=42");
    expect(firstParagraph(md)).toBe("Ibn Battuta (24 February 1304) was a traveller.");
  });
});

describe("parseGuesserSpec & formatGuesserKey", () => {
  it("parses bare model IDs and model@effort specs", () => {
    expect(parseGuesserSpec("openai/gpt-6.2-sol")).toEqual({ model: "openai/gpt-6.2-sol" });
    expect("effort" in parseGuesserSpec("openai/gpt-6.2-sol")).toBe(false);
    expect(parseGuesserSpec("openai/gpt-6.2-sol@high")).toEqual({ model: "openai/gpt-6.2-sol", effort: "high" });
    expect(parseGuesserSpec(" anthropic/claude-opus-5.5@xhigh ")).toEqual({ model: "anthropic/claude-opus-5.5", effort: "xhigh" });
    expect(parseGuesserSpec("google/gemini-4-neon@none")).toEqual({ model: "google/gemini-4-neon", effort: "none" });
    expect(parseGuesserSpec("google/gemini-4-neon@low")).toEqual({ model: "google/gemini-4-neon", effort: "low" });
    expect(parseGuesserSpec("google/gemini-4-neon@medium")).toEqual({ model: "google/gemini-4-neon", effort: "medium" });
  });

  it("rejects empty specs, missing models, and invalid effort suffixes", () => {
    expect(() => parseGuesserSpec("")).toThrow(/empty/i);
    expect(() => parseGuesserSpec("   ")).toThrow(/empty/i);
    expect(() => parseGuesserSpec("@high")).toThrow(/missing model/i);
    expect(() => parseGuesserSpec("openai/gpt-6.2-sol@")).toThrow(/invalid reasoning effort/i);
    expect(() => parseGuesserSpec("openai/gpt-6.2-sol@ultra")).toThrow(/invalid reasoning effort "ultra"/);
    expect(() => parseGuesserSpec("openai/gpt-6.2-sol@high@low")).toThrow(/invalid reasoning effort/);
  });

  it("formats guesser keys with effort only when set", () => {
    expect(formatGuesserKey("openai/gpt-6.2-sol")).toBe("openai/gpt-6.2-sol");
    expect(formatGuesserKey("openai/gpt-6.2-sol", undefined)).toBe("openai/gpt-6.2-sol");
    expect(formatGuesserKey("openai/gpt-6.2-sol", "high")).toBe("openai/gpt-6.2-sol@high");
  });
});

describe("tCritical95", () => {
  it("matches exact Student-t 0.975 quantiles for small and large df", () => {
    expect(tCritical95(1)).toBeCloseTo(12.706205, 5);
    expect(tCritical95(2)).toBeCloseTo(4.302653, 5);
    expect(tCritical95(10)).toBeCloseTo(2.228139, 5);
    expect(tCritical95(30)).toBeCloseTo(2.042272, 5);
    expect(tCritical95(40)).toBeCloseTo(2.021075, 5);
    expect(tCritical95(100)).toBeCloseTo(1.983972, 5);
    expect(() => tCritical95(0)).toThrow();
  });
});

describe("leaderboard", () => {
  const game = (
    guesser: string,
    outcome: GameResult["outcome"],
    turnsUsed: number,
    opts: { targetId?: string; effort?: ReasoningEffort; cost?: number; answererCost?: number } = {},
  ): GameResult => ({
    id: Math.random().toString(),
    target: { id: opts.targetId ?? "t", title: opts.targetId ?? "T", category: "place" },
    guesser,
    ...(opts.effort !== undefined ? { guesserEffort: opts.effort } : {}),
    answerer: "a",
    revealCategory: true,
    outcome,
    turnsUsed,
    events: [],
    usage: {
      guesser: { ...emptyUsage(), cost: opts.cost ?? 0.05 },
      answerer: { ...emptyUsage(), cost: opts.answererCost ?? 0.02 },
      judge: emptyUsage(),
    },
    durationMs: 1000,
    startedAt: "",
  });

  it("computes penalized avgTurns and leaves infrastructure errors out of all averages", () => {
    const rows = leaderboard([
      game("slow", "won", 15),
      game("slow", "lost", 20),
      game("fast", "won", 5),
      game("fast", "forfeit", 3),
      game("fast", "error", 1, { cost: 9 }),
    ]);
    expect(rows.map((r) => r.guesser)).toEqual(["fast", "slow"]);
    expect(rows[0]).toMatchObject({
      games: 2,
      wins: 1,
      winRate: 0.5,
      avgTurns: 13, // (5 + 21) / 2
      avgTurnsCi95: null, // single target "t"
      avgTurnsOnWins: 5,
      forfeits: 1,
      errors: 1,
      guesserCostPerGame: 0.05,
    });
    expect(rows[0]!.costPerGame).toBeCloseTo(0.07);
    expect(rows[1]!.avgTurns).toBe(18); // (15 + 21) / 2
    expect(rows[1]!.score).toBeCloseTo(0.4);
  });

  it("falls back to MAX_TURNS + 1 (21) when a model has 0 scored games or 0 wins", () => {
    const rows = leaderboard([
      game("only-errors", "error", 1),
      game("all-losses", "lost", 20, { targetId: "t1" }),
      game("all-losses", "forfeit", 4, { targetId: "t2" }),
    ]);
    const errRow = rows.find((r) => r.guesser === "only-errors")!;
    expect(errRow).toMatchObject({ games: 0, wins: 0, avgTurns: 21, avgTurnsCi95: null, avgTurnsOnWins: null, errors: 1 });
    const lossRow = rows.find((r) => r.guesser === "all-losses")!;
    expect(lossRow).toMatchObject({ games: 2, wins: 0, avgTurns: 21, avgTurnsCi95: 0, avgTurnsOnWins: null });
  });

  it("groups by (guesser, guesserEffort) into distinct rows while preserving base model ID", () => {
    const rows = leaderboard([
      game("openai/gpt-6.2-sol", "won", 18, { effort: "low", targetId: "t1", cost: 0.01 }),
      game("openai/gpt-6.2-sol", "lost", 20, { effort: "low", targetId: "t2", cost: 0.01 }),
      game("openai/gpt-6.2-sol", "won", 10, { effort: "high", targetId: "t1", cost: 0.08 }),
      game("openai/gpt-6.2-sol", "won", 12, { effort: "high", targetId: "t2", cost: 0.08 }),
      game("openai/gpt-6.2-sol", "won", 14, { targetId: "t1", cost: 0.04 }),
      game("openai/gpt-6.2-sol", "won", 16, { targetId: "t2", cost: 0.04 }),
    ]);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => ({ guesser: r.guesser, effort: r.effort, avgTurns: r.avgTurns }))).toEqual([
      { guesser: "openai/gpt-6.2-sol", effort: "high", avgTurns: 11 },
      { guesser: "openai/gpt-6.2-sol", effort: undefined, avgTurns: 15 },
      { guesser: "openai/gpt-6.2-sol", effort: "low", avgTurns: 19.5 },
    ]);
    expect("effort" in rows[1]!).toBe(false);
  });

  it("computes across-target 95% Student-t CI for 1-trial, multi-trial, large-T, and < 2 targets", () => {
    // 1 target with multiple trials -> still T = 1 -> null
    const singleTarget = leaderboard([
      game("m", "won", 8, { targetId: "t1" }),
      game("m", "won", 14, { targetId: "t1" }),
    ]);
    expect(singleTarget[0]!.avgTurnsCi95).toBeNull();

    // 1 trial/target across 4 targets: x = [8, 12, 16, 21]
    // mean = 14.25, sum((x - 14.25)^2) = 39.0625 + 5.0625 + 3.0625 + 45.5625 = 92.75
    // s = sqrt(92.75 / 3) = 5.560275772537426, se = s / 2 = 2.780137886268713
    // df = 3 -> t_{0.975, 3} = 3.182446 -> ci95 = 3.182446 * 2.780137886268713 = 8.847638...
    const oneTrial = leaderboard([
      game("m", "won", 8, { targetId: "t1" }),
      game("m", "won", 12, { targetId: "t2" }),
      game("m", "won", 16, { targetId: "t3" }),
      game("m", "lost", 20, { targetId: "t4" }),
      game("m", "error", 1, { targetId: "t5" }), // excluded from T
    ]);
    expect(oneTrial[0]!.avgTurns).toBeCloseTo(14.25, 10);
    expect(oneTrial[0]!.avgTurnsCi95).toBeCloseTo(3.182446 * Math.sqrt(92.75 / 3) / Math.sqrt(4), 5);

    // Multi-trial across 3 targets:
    // t1: [8, 12] -> mean 10
    // t2: [14, 16] -> mean 15
    // t3: [19, lost(21)] -> mean 20
    // Target means = [10, 15, 20], mu = 15, s = sqrt((25 + 0 + 25) / 2) = 5, se = 5 / sqrt(3)
    // df = 2 -> t_{0.975, 2} = 4.302653 -> ci95 = 4.302653 * 5 / sqrt(3)
    const multiTrial = leaderboard([
      game("m", "won", 8, { targetId: "t1" }),
      game("m", "won", 12, { targetId: "t1" }),
      game("m", "won", 14, { targetId: "t2" }),
      game("m", "won", 16, { targetId: "t2" }),
      game("m", "won", 19, { targetId: "t3" }),
      game("m", "lost", 20, { targetId: "t3" }),
    ]);
    expect(multiTrial[0]!.avgTurns).toBeCloseTo(15, 10);
    expect(multiTrial[0]!.avgTurnsCi95).toBeCloseTo((4.302653 * 5) / Math.sqrt(3), 5);

    // Large T = 41 (df = 40 > 30): alternating 10 and 20 (21 of 10, 20 of 20)
    const manyGames: GameResult[] = [];
    for (let i = 0; i < 41; i++) {
      manyGames.push(game("m", "won", i % 2 === 0 ? 10 : 20, { targetId: `t${i}` }));
    }
    const largeT = leaderboard(manyGames);
    const xs = Array.from({ length: 41 }, (_, i) => (i % 2 === 0 ? 10 : 20));
    const mu = xs.reduce((a, b) => a + b, 0) / 41;
    const s = Math.sqrt(xs.reduce((a, x) => a + (x - mu) ** 2, 0) / 40);
    expect(largeT[0]!.avgTurnsCi95).toBeCloseTo(2.021075 * (s / Math.sqrt(41)), 5);
  });

  it("sorts primarily by avgTurns ascending, tie-breaking by winRate descending then guesserCostPerGame ascending", () => {
    // avgTurns takes precedence over winRate and combined score:
    // "fast-two-of-three": 2 wins in 6 turns + 1 loss (21) => avgTurns = 11, winRate = 2/3
    // "slow-all-wins": 3 wins in 19 turns => avgTurns = 19, winRate = 1.0
    const primary = leaderboard([
      game("slow-all-wins", "won", 19, { targetId: "t1", cost: 0.01 }),
      game("slow-all-wins", "won", 19, { targetId: "t2", cost: 0.01 }),
      game("slow-all-wins", "won", 19, { targetId: "t3", cost: 0.01 }),
      game("fast-two-of-three", "won", 6, { targetId: "t1", cost: 0.1 }),
      game("fast-two-of-three", "won", 6, { targetId: "t2", cost: 0.1 }),
      game("fast-two-of-three", "lost", 20, { targetId: "t3", cost: 0.1 }),
    ]);
    expect(primary.map((r) => r.guesser)).toEqual(["fast-two-of-three", "slow-all-wins"]);

    // Tie-break 1: equal avgTurns (15), higher winRate wins
    // "high-win": [15, 15] -> avgTurns = 15, winRate = 1.0, cost = 0.20
    // "low-win": [9, lost(21)] -> avgTurns = 15, winRate = 0.5, cost = 0.01
    // Tie-break 2: equal avgTurns (15) and winRate (0.5), lower guesserCostPerGame wins
    // "low-win-expensive": [9, lost(21)] -> avgTurns = 15, winRate = 0.5, cost = 0.09
    const ties = leaderboard([
      game("low-win-expensive", "won", 9, { targetId: "t1", cost: 0.09, answererCost: 0.001 }),
      game("low-win-expensive", "lost", 20, { targetId: "t2", cost: 0.09, answererCost: 0.001 }),
      game("low-win-cheap", "won", 9, { targetId: "t1", cost: 0.01, answererCost: 0.5 }),
      game("low-win-cheap", "lost", 20, { targetId: "t2", cost: 0.01, answererCost: 0.5 }),
      game("high-win", "won", 15, { targetId: "t1", cost: 0.2 }),
      game("high-win", "won", 15, { targetId: "t2", cost: 0.2 }),
    ]);
    expect(ties.map((r) => r.guesser)).toEqual(["high-win", "low-win-cheap", "low-win-expensive"]);
  });
});
