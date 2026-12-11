import type { ReasoningEffort } from "../engine/chat";
import { MAX_TURNS } from "../engine/rules";
import { formatGuesserKey, gameCost, leaderboard } from "../engine/scoring";
import type { GameResult } from "../engine/types";

export interface GuesserComparison {
  guesser: string;
  effort?: ReasoningEffort;
  games: { base: number; alt: number };
  winRate: { base: number; alt: number };
  avgTurns: { base: number; alt: number; delta: number };
  answererCostPerGame: { base: number; alt: number };
  costPerGame: { base: number; alt: number };
  forfeits: { base: number; alt: number };
  errors: { base: number; alt: number };
  rank: { base: number; alt: number };
}

export interface RunComparison {
  sharedPairs: number;
  games: { base: number; alt: number };
  answerer: { base: string[]; alt: string[] };
  answererCostPerGame: { base: number; alt: number };
  costPerGame: { base: number; alt: number };
  // Spearman rank correlation of the two leaderboards' orderings; null under two guessers.
  rankCorrelation: number | null;
  rows: GuesserComparison[];
  accuracy?: { base?: number | null; alt?: number | null };
  warnings?: string[];
}

const pairKey = (g: GameResult) => `${formatGuesserKey(g.guesser, g.guesserEffort)}|${g.target.id}`;
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export function spearman(a: number[], b: number[]): number | null {
  const n = a.length;
  if (n < 2) return null;
  const d2 = a.reduce((acc, r, i) => acc + (r - b[i]!) ** 2, 0);
  return 1 - (6 * d2) / (n * (n * n - 1));
}

// Compares two runs on the (guesser, effort, target) pairs both played. All trials
// of a shared pair count on each side, so runs with different trial counts still line up.
export function compareRuns(
  base: GameResult[],
  alt: GameResult[],
  accuracy?: { base?: number | null; alt?: number | null },
): RunComparison {
  const altKeys = new Set(alt.map(pairKey));
  const shared = new Set(base.map(pairKey).filter((k) => altKeys.has(k)));
  const b = base.filter((g) => shared.has(pairKey(g)));
  const a = alt.filter((g) => shared.has(pairKey(g)));
  const scored = (gs: GameResult[]) => gs.filter((g) => g.outcome !== "error");

  const bRows = leaderboard(b);
  const aRows = leaderboard(a);
  const aByKey = new Map(aRows.map((r, i) => [formatGuesserKey(r.guesser, r.effort), { r, rank: i + 1 }]));
  const ansCost = (gs: GameResult[], key: string) =>
    mean(scored(gs).filter((g) => formatGuesserKey(g.guesser, g.guesserEffort) === key).map((g) => g.usage.answerer.cost));

  const rows: GuesserComparison[] = [];
  bRows.forEach((br, i) => {
    const key = formatGuesserKey(br.guesser, br.effort);
    const alt = aByKey.get(key);
    if (!alt) return;
    const ar = alt.r;
    rows.push({
      guesser: br.guesser,
      ...(br.effort !== undefined ? { effort: br.effort } : {}),
      games: { base: br.games, alt: ar.games },
      winRate: { base: br.winRate, alt: ar.winRate },
      avgTurns: { base: br.avgTurns, alt: ar.avgTurns, delta: ar.avgTurns - br.avgTurns },
      answererCostPerGame: { base: ansCost(b, key), alt: ansCost(a, key) },
      costPerGame: { base: br.costPerGame, alt: ar.costPerGame },
      forfeits: { base: br.forfeits, alt: ar.forfeits },
      errors: { base: br.errors, alt: ar.errors },
      rank: { base: i + 1, alt: alt.rank },
    });
  });

  // Re-rank within the guessers both sides have, so the correlation isn't skewed by missing rows.
  const altOrder = [...rows].sort((x, y) => x.rank.alt - y.rank.alt);
  const altRank = new Map(altOrder.map((r, i) => [r, i + 1]));
  const rankCorrelation = spearman(
    rows.map((_, i) => i + 1),
    rows.map((r) => altRank.get(r)!),
  );

  const baseTurns = [...new Set(b.map((g) => g.maxTurns ?? MAX_TURNS))].sort((x, y) => x - y);
  const altTurns = [...new Set(a.map((g) => g.maxTurns ?? MAX_TURNS))].sort((x, y) => x - y);
  const baseReveal = [...new Set(b.map((g) => g.revealCategory))].sort();
  const altReveal = [...new Set(a.map((g) => g.revealCategory))].sort();
  const warnings: string[] = [];
  if (b.length && a.length && baseTurns.join(",") !== altTurns.join(",")) {
    warnings.push(`maxTurns differs (base: ${baseTurns.join(",")}, alt: ${altTurns.join(",")})`);
  }
  if (b.length && a.length && baseReveal.join(",") !== altReveal.join(",")) {
    warnings.push(`revealCategory differs (base: ${baseReveal.join(",")}, alt: ${altReveal.join(",")})`);
  }

  return {
    sharedPairs: shared.size,
    games: { base: b.length, alt: a.length },
    answerer: { base: [...new Set(b.map((g) => g.answerer))], alt: [...new Set(a.map((g) => g.answerer))] },
    answererCostPerGame: { base: mean(scored(b).map((g) => g.usage.answerer.cost)), alt: mean(scored(a).map((g) => g.usage.answerer.cost)) },
    costPerGame: { base: mean(scored(b).map(gameCost)), alt: mean(scored(a).map(gameCost)) },
    rankCorrelation,
    rows,
    ...(accuracy ? { accuracy } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

const pct = (x: number) => `${(x * 100).toFixed(0)}%`.padStart(4);
const usd = (x: number) => `$${x.toFixed(4)}`;
const signed = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(1)}`;

export function formatComparison(c: RunComparison, names: { base: string; alt: string }): string[] {
  const lines = [
    `base ${names.base} (answerer ${c.answerer.base.join(", ") || "-"})`,
    `alt  ${names.alt} (answerer ${c.answerer.alt.join(", ") || "-"})`,
    `${c.sharedPairs} shared guesser/target pairs: ${c.games.base} base games, ${c.games.alt} alt games`,
    "",
    `${"guesser".padEnd(34)} ${"rank".padEnd(7)} ${"win".padEnd(11)} ${"turns".padEnd(18)} ${"answerer $/game".padEnd(21)} ${"total $/game".padEnd(21)} forfeits  errors`,
  ];
  for (const r of c.rows) {
    lines.push(
      [
        formatGuesserKey(r.guesser, r.effort).padEnd(34),
        `${r.rank.base}→${r.rank.alt}`.padEnd(7),
        `${pct(r.winRate.base)}→${pct(r.winRate.alt)}`.padEnd(11),
        `${r.avgTurns.base.toFixed(1)}→${r.avgTurns.alt.toFixed(1)} (${signed(r.avgTurns.delta)})`.padEnd(18),
        `${usd(r.answererCostPerGame.base)}→${usd(r.answererCostPerGame.alt)}`.padEnd(21),
        `${usd(r.costPerGame.base)}→${usd(r.costPerGame.alt)}`.padEnd(21),
        `${r.forfeits.base}→${r.forfeits.alt}`.padEnd(9),
        `${r.errors.base}→${r.errors.alt}`,
      ].join(" "),
    );
  }
  const saved = c.answererCostPerGame.base > 0 ? 1 - c.answererCostPerGame.alt / c.answererCostPerGame.base : null;
  lines.push(
    "",
    `answerer $/game ${usd(c.answererCostPerGame.base)} → ${usd(c.answererCostPerGame.alt)}${saved !== null ? ` (${saved >= 0 ? "saves" : "costs"} ${pct(Math.abs(saved)).trim()})` : ""}`,
    `total $/game    ${usd(c.costPerGame.base)} → ${usd(c.costPerGame.alt)}`,
    `rank correlation (Spearman) ${c.rankCorrelation === null ? "n/a" : c.rankCorrelation.toFixed(2)}`,
  );
  if (c.accuracy) {
    const er = (x?: number | null) => (x === undefined || x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
    lines.push(`Jev disagrees with answerer ${er(c.accuracy.base)} → ${er(c.accuracy.alt)} (whole runs, not just shared games)`);
  }
  for (const w of c.warnings ?? []) lines.push(`warning: ${w}`);
  return lines;
}
