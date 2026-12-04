import { describe, expect, it } from "vitest";
import { compareRuns, formatComparison, spearman } from "../src/bench/compare";
import type { ReasoningEffort } from "../src/engine/chat";
import { emptyUsage, type GameResult } from "../src/engine/types";

const HYDROGEN = "google/gemini-4-hydrogen";
const HAIKU = "anthropic/claude-haiku-5.5";

function game(o: {
  guesser: string;
  effort?: ReasoningEffort;
  target: string;
  answerer: string;
  outcome?: GameResult["outcome"];
  turns: number;
  answererCost: number;
  guesserCost?: number;
  trial?: number;
}): GameResult {
  return {
    id: `${o.guesser}__${o.target}__t${o.trial ?? 1}`,
    target: { id: o.target, title: o.target, category: "place" },
    guesser: o.guesser,
    ...(o.effort ? { guesserEffort: o.effort } : {}),
    answerer: o.answerer,
    revealCategory: true,
    outcome: o.outcome ?? "won",
    turnsUsed: o.turns,
    events: [],
    usage: {
      guesser: { ...emptyUsage(), cost: o.guesserCost ?? 0.01 },
      answerer: { ...emptyUsage(), cost: o.answererCost },
      judge: emptyUsage(),
    },
    durationMs: 1000,
    startedAt: "",
  };
}

describe("spearman", () => {
  it("is 1 for identical orderings, -1 for reversed, null under two", () => {
    expect(spearman([1, 2, 3], [1, 2, 3])).toBe(1);
    expect(spearman([1, 2, 3], [3, 2, 1])).toBe(-1);
    expect(spearman([1], [1])).toBeNull();
  });
});

describe("compareRuns", () => {
  // Base: two guessers on paris+tokyo+rome (two trials on paris). Alt only played paris and tokyo,
  // plus a target and a guesser base never played.
  const base = [
    game({ guesser: "a/fast", effort: "high", target: "paris", answerer: HYDROGEN, turns: 5, answererCost: 0.02 }),
    game({ guesser: "a/fast", effort: "high", target: "paris", answerer: HYDROGEN, turns: 7, answererCost: 0.02, trial: 2 }),
    game({ guesser: "a/fast", effort: "high", target: "tokyo", answerer: HYDROGEN, turns: 9, answererCost: 0.02 }),
    game({ guesser: "a/fast", effort: "high", target: "rome", answerer: HYDROGEN, turns: 20, outcome: "lost", answererCost: 0.02 }),
    game({ guesser: "b/slow", target: "paris", answerer: HYDROGEN, turns: 12, answererCost: 0.04 }),
    game({ guesser: "b/slow", target: "tokyo", answerer: HYDROGEN, turns: 14, answererCost: 0.04 }),
  ];
  const alt = [
    game({ guesser: "a/fast", effort: "high", target: "paris", answerer: HAIKU, turns: 15, answererCost: 0.01 }),
    game({ guesser: "a/fast", effort: "high", target: "tokyo", answerer: HAIKU, turns: 20, outcome: "lost", answererCost: 0.01 }),
    game({ guesser: "b/slow", target: "paris", answerer: HAIKU, turns: 4, answererCost: 0.01 }),
    game({ guesser: "b/slow", target: "tokyo", answerer: HAIKU, turns: 6, answererCost: 0.01 }),
    game({ guesser: "b/slow", target: "lima", answerer: HAIKU, turns: 3, answererCost: 0.01 }),
    game({ guesser: "c/new", target: "paris", answerer: HAIKU, turns: 3, answererCost: 0.01 }),
  ];
  const c = compareRuns(base, alt, { base: 0.05, alt: null });

  it("intersects on guesser+effort+target and counts every trial of a shared pair", () => {
    expect(c.sharedPairs).toBe(4);
    expect(c.games).toEqual({ base: 5, alt: 4 });
    expect(c.answerer).toEqual({ base: [HYDROGEN], alt: [HAIKU] });
  });

  it("computes per-guesser win rate, penalized turns and deltas, costs and ranks", () => {
    expect(c.rows.map((r) => `${r.guesser}@${r.effort ?? ""}`)).toEqual(["a/fast@high", "b/slow@"]);
    const [fast, slow] = c.rows;
    expect(fast!.games).toEqual({ base: 3, alt: 2 });
    expect(fast!.winRate).toEqual({ base: 1, alt: 0.5 });
    // Base (5+7+9)/3 = 7; alt (15 + 21 for a loss)/2 = 18.
    expect(fast!.avgTurns).toEqual({ base: 7, alt: 18, delta: 11 });
    expect(fast!.answererCostPerGame.base).toBeCloseTo(0.02);
    expect(fast!.answererCostPerGame.alt).toBeCloseTo(0.01);
    expect(fast!.costPerGame.base).toBeCloseTo(0.03);
    expect(fast!.rank).toEqual({ base: 1, alt: 2 });
    expect(slow!.avgTurns).toEqual({ base: 13, alt: 5, delta: -8 });
    expect(slow!.rank).toEqual({ base: 2, alt: 1 });
  });

  it("summarizes answerer cost and ordering stability across the shared games", () => {
    expect(c.answererCostPerGame.base).toBeCloseTo((0.02 * 3 + 0.04 * 2) / 5);
    expect(c.answererCostPerGame.alt).toBeCloseTo(0.01);
    expect(c.rankCorrelation).toBe(-1);
  });

  it("keeps errors out of averages but counts them", () => {
    const withError = compareRuns(base, [...alt, game({ guesser: "b/slow", target: "paris", answerer: HAIKU, outcome: "error", turns: 0, answererCost: 0, trial: 2 })]);
    const slow = withError.rows.find((r) => r.guesser === "b/slow")!;
    expect(slow.errors).toEqual({ base: 0, alt: 1 });
    expect(slow.answererCostPerGame.alt).toBeCloseTo(0.01);
  });

  it("formats a table with per-guesser rows and an overall summary", () => {
    const text = formatComparison(c, { base: "main", alt: "haiku-answerer" }).join("\n");
    expect(text).toContain(`base main (answerer ${HYDROGEN})`);
    expect(text).toContain("4 shared guesser/target pairs: 5 base games, 4 alt games");
    expect(text).toMatch(/a\/fast@high\s+1→2\s+100%→ 50%\s+7\.0→18\.0 \(\+11\.0\)/);
    expect(text).toMatch(/b\/slow\s+2→1 .*13\.0→5\.0 \(-8\.0\)/);
    expect(text).toContain("answerer $/game $0.0280 → $0.0100 (saves 64%)");
    expect(text).toContain("rank correlation (Spearman) -1.00");
    expect(text).toContain("Jev disagrees with answerer 5.0% → n/a");
  });

  it("handles runs with nothing in common", () => {
    const none = compareRuns(base, [game({ guesser: "z/z", target: "x", answerer: HAIKU, turns: 3, answererCost: 0.01 })]);
    expect(none.sharedPairs).toBe(0);
    expect(none.rows).toEqual([]);
    expect(none.rankCorrelation).toBeNull();
    expect(formatComparison(none, { base: "a", alt: "b" }).join("\n")).toContain("rank correlation (Spearman) n/a");
  });
});
