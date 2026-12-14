import { REASONING_EFFORTS, isReasoningEffort, type ReasoningEffort } from "./chat";
import { calculateCost, standardPricingFor } from "./models";
import { MAX_TURNS, combinedScore, penalizedTurns } from "./rules";
import type { GameResult } from "./types";

export interface GuesserSpec {
  model: string;
  effort?: ReasoningEffort;
}

export function parseGuesserSpec(spec: string): GuesserSpec {
  const trimmed = spec.trim();
  if (!trimmed) throw new Error("guesser spec cannot be empty");
  const at = trimmed.indexOf("@");
  if (at === -1) return { model: trimmed };
  const model = trimmed.slice(0, at);
  const effort = trimmed.slice(at + 1);
  if (!model) throw new Error(`invalid guesser spec "${spec}": missing model before "@"`);
  if (!isReasoningEffort(effort)) {
    throw new Error(`invalid reasoning effort "${effort}" in guesser spec "${spec}" (expected one of: ${REASONING_EFFORTS.join(", ")})`);
  }
  return { model, effort };
}

export function formatGuesserKey(model: string, effort?: ReasoningEffort, effortSchedule?: string): string {
  if (effortSchedule) return `${model}@${effortSchedule}`;
  return effort ? `${model}@${effort}` : model;
}

export interface LeaderboardRow {
  guesser: string;
  effort?: ReasoningEffort;
  effortSchedule?: string;
  games: number;
  wins: number;
  winRate: number;
  winRateCi95: number | null;
  avgTurns: number;
  avgTurnsCi95: number | null;
  avgTurnsOnWins: number | null;
  score: number;
  forfeits: number;
  errors: number;
  costPerGame: number;
  guesserCostPerGame: number;
  guesserStandardCostPerGame: number;
  tokensPerGame: number;
  secondsPerGame: number;
  invalidPerGame: number;
  wrongGuessesPerGame: number;
}

// Two-sided 95% (one-sided 0.975) Student-t critical values for df = 1..30.
const T_CRIT_95_TABLE: readonly number[] = [
  12.706205, 4.302653, 3.182446, 2.776445, 2.570582, 2.446912, 2.364624, 2.306004, 2.262157, 2.228139,
  2.200985, 2.178813, 2.160369, 2.144787, 2.13145, 2.119905, 2.109816, 2.100922, 2.093024, 2.085963,
  2.079614, 2.073873, 2.068658, 2.063899, 2.059539, 2.055529, 2.051831, 2.048407, 2.04523, 2.042272,
];

const Z_975 = 1.959963984540054;
const CF_G1 = (Z_975 ** 3 + Z_975) / 4;
const CF_G2 = (5 * Z_975 ** 5 + 16 * Z_975 ** 3 + 3 * Z_975) / 96;
const CF_G3 = (3 * Z_975 ** 7 + 19 * Z_975 ** 5 + 17 * Z_975 ** 3 - 15 * Z_975) / 384;
const CF_G4 = (79 * Z_975 ** 9 + 776 * Z_975 ** 7 + 1482 * Z_975 ** 5 - 1920 * Z_975 ** 3 - 945 * Z_975) / 92160;

/** Two-sided 95% Student-t critical value t_{0.975, df}. Exact table for df <= 30, Cornish-Fisher (< 3e-8 error) above. */
export function tCritical95(df: number): number {
  if (!Number.isInteger(df) || df < 1) throw new Error(`degrees of freedom must be a positive integer, got ${df}`);
  if (df <= T_CRIT_95_TABLE.length) return T_CRIT_95_TABLE[df - 1]!;
  return Z_975 + CF_G1 / df + CF_G2 / df ** 2 + CF_G3 / df ** 3 + CF_G4 / df ** 4;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

function acrossTargetCi95(scored: GameResult[], metric: (g: GameResult) => number): number | null {
  const byTarget = new Map<string, number[]>();
  for (const g of scored) {
    const val = metric(g);
    const list = byTarget.get(g.target.id);
    if (list) list.push(val);
    else byTarget.set(g.target.id, [val]);
  }
  const targetMeans = [...byTarget.values()].map(mean);
  const T = targetMeans.length;
  if (T < 2) return null;
  const mu = mean(targetMeans);
  const variance = targetMeans.reduce((acc, x) => acc + (x - mu) ** 2, 0) / (T - 1);
  return tCritical95(T - 1) * (Math.sqrt(variance) / Math.sqrt(T));
}

export function gameCost(g: GameResult): number {
  return g.usage.guesser.cost + g.usage.answerer.cost + g.usage.judge.cost;
}

export function guesserStandardCost(g: GameResult): number {
  const pricing = standardPricingFor(g.guesser);
  const u = g.usage.guesser;
  if (!pricing) return u.cost;
  return calculateCost(pricing, {
    input: Math.max(0, u.promptTokens - u.cachedTokens),
    cachedInput: u.cachedTokens,
    output: u.completionTokens,
    flex: false,
  });
}

export function leaderboard(results: GameResult[]): LeaderboardRow[] {
  const byKey = new Map<string, GameResult[]>();
  for (const r of results) {
    const key = formatGuesserKey(r.guesser, r.guesserEffort, r.guesserEffortSchedule);
    const list = byKey.get(key);
    if (list) list.push(r);
    else byKey.set(key, [r]);
  }
  const rows: LeaderboardRow[] = [];
  for (const all of byKey.values()) {
    const first = all[0]!;
    const scored = all.filter((g) => g.outcome !== "error");
    const wins = scored.filter((g) => g.outcome === "won");
    rows.push({
      guesser: first.guesser,
      ...(first.guesserEffort !== undefined ? { effort: first.guesserEffort } : {}),
      ...(first.guesserEffortSchedule !== undefined ? { effortSchedule: first.guesserEffortSchedule } : {}),
      games: scored.length,
      wins: wins.length,
      winRate: scored.length ? wins.length / scored.length : 0,
      winRateCi95: acrossTargetCi95(scored, (g) => (g.outcome === "won" ? 1 : 0)),
      avgTurns: scored.length
        ? mean(scored.map((g) => penalizedTurns(g.outcome, g.turnsUsed, g.maxTurns ?? MAX_TURNS)))
        : (all[0]?.maxTurns ?? MAX_TURNS) + 1,
      avgTurnsCi95: acrossTargetCi95(scored, (g) => penalizedTurns(g.outcome, g.turnsUsed, g.maxTurns ?? MAX_TURNS)),
      avgTurnsOnWins: wins.length ? mean(wins.map((g) => g.turnsUsed)) : null,
      score: mean(scored.map((g) => combinedScore(g.outcome === "won", g.turnsUsed))),
      forfeits: scored.filter((g) => g.outcome === "forfeit").length,
      errors: all.length - scored.length,
      costPerGame: mean(scored.map(gameCost)),
      guesserCostPerGame: mean(scored.map((g) => g.usage.guesser.cost)),
      guesserStandardCostPerGame: mean(scored.map(guesserStandardCost)),
      tokensPerGame: mean(scored.map((g) => g.usage.guesser.promptTokens + g.usage.guesser.completionTokens)),
      secondsPerGame: mean(scored.map((g) => g.durationMs / 1000)),
      invalidPerGame: mean(scored.map((g) => g.events.filter((e) => e.type === "question" && e.answer === "invalid_question").length)),
      wrongGuessesPerGame: mean(scored.map((g) => g.events.filter((e) => e.type === "guess" && !e.correct).length)),
    });
  }
  return rows.sort(
    (a, b) => b.winRate - a.winRate || a.avgTurns - b.avgTurns || a.guesserStandardCostPerGame - b.guesserStandardCostPerGame,
  );
}
