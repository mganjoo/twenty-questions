import { describe, expect, it } from "vitest";
import { extractToMarkdown, firstParagraph } from "../src/engine/wiki";
import { leaderboard } from "../src/engine/scoring";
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

describe("leaderboard", () => {
  const game = (guesser: string, outcome: GameResult["outcome"], turnsUsed: number, cost = 0.05, answererCost = 0.02): GameResult => ({
    id: Math.random().toString(),
    target: { id: "t", title: "T", category: "place" },
    guesser,
    answerer: "a",
    revealCategory: true,
    outcome,
    turnsUsed,
    events: [],
    usage: { guesser: { ...emptyUsage(), cost }, answerer: { ...emptyUsage(), cost: answererCost }, judge: emptyUsage() },
    durationMs: 1000,
    startedAt: "",
  });

  it("ranks by combined score and leaves infrastructure errors out of the averages", () => {
    const rows = leaderboard([
      game("slow", "won", 15),
      game("slow", "lost", 20),
      game("fast", "won", 5),
      game("fast", "forfeit", 3),
      game("fast", "error", 1, 9),
    ]);
    expect(rows.map((r) => r.guesser)).toEqual(["fast", "slow"]);
    expect(rows[0]).toMatchObject({ games: 2, wins: 1, winRate: 0.5, avgTurnsOnWins: 5, forfeits: 1, errors: 1, guesserCostPerGame: 0.05 });
    expect(rows[0]!.costPerGame).toBeCloseTo(0.07);
    expect(rows[1]!.score).toBeCloseTo(0.4);
  });
});
