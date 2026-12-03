import { combinedScore } from "./rules";
import type { GameResult } from "./types";

export interface LeaderboardRow {
  guesser: string;
  games: number;
  wins: number;
  winRate: number;
  avgTurnsOnWins: number | null;
  score: number;
  forfeits: number;
  errors: number;
  costPerGame: number;
  guesserCostPerGame: number;
  tokensPerGame: number;
  secondsPerGame: number;
  invalidPerGame: number;
  wrongGuessesPerGame: number;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export function gameCost(g: GameResult): number {
  return g.usage.guesser.cost + g.usage.answerer.cost + g.usage.judge.cost;
}

export function leaderboard(results: GameResult[]): LeaderboardRow[] {
  const byGuesser = new Map<string, GameResult[]>();
  for (const r of results) {
    if (!byGuesser.has(r.guesser)) byGuesser.set(r.guesser, []);
    byGuesser.get(r.guesser)!.push(r);
  }
  const rows: LeaderboardRow[] = [];
  for (const [guesser, all] of byGuesser) {
    const scored = all.filter((g) => g.outcome !== "error");
    const wins = scored.filter((g) => g.outcome === "won");
    rows.push({
      guesser,
      games: scored.length,
      wins: wins.length,
      winRate: scored.length ? wins.length / scored.length : 0,
      avgTurnsOnWins: wins.length ? mean(wins.map((g) => g.turnsUsed)) : null,
      score: mean(scored.map((g) => combinedScore(g.outcome === "won", g.turnsUsed))),
      forfeits: scored.filter((g) => g.outcome === "forfeit").length,
      errors: all.length - scored.length,
      costPerGame: mean(scored.map(gameCost)),
      guesserCostPerGame: mean(scored.map((g) => g.usage.guesser.cost)),
      tokensPerGame: mean(scored.map((g) => g.usage.guesser.promptTokens + g.usage.guesser.completionTokens)),
      secondsPerGame: mean(scored.map((g) => g.durationMs / 1000)),
      invalidPerGame: mean(scored.map((g) => g.events.filter((e) => e.type === "question" && e.answer === "invalid_question").length)),
      wrongGuessesPerGame: mean(scored.map((g) => g.events.filter((e) => e.type === "guess" && !e.correct).length)),
    });
  }
  return rows.sort((a, b) => b.score - a.score || b.winRate - a.winRate);
}
