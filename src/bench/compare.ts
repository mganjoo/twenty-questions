import { REASONING_EFFORTS, type ReasoningEffort } from "../engine/chat";
import {
  type EffortSchedule,
  formatEffortSchedule,
  normalizeEffortSchedule,
  resolveScheduledEffort,
} from "../engine/guesser";
import { MAX_TURNS, penalizedTurns } from "../engine/rules";
import {
  type LeaderboardRow,
  formatGuesserKey,
  gameCost,
  guesserStandardCost,
  leaderboard,
} from "../engine/scoring";
import { type GameResult, cumulativeByTurn } from "../engine/types";
import { type BenchGuesserSpec, formatBenchGuesserSpec, parseBenchGuesserSpec } from "./config";
import { type Job, jobGameId, jobGuesserKey } from "./runner";

export interface GuesserComparison {
  guesser: string;
  effort?: ReasoningEffort;
  effortSchedule?: string;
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

const guesserArmKey = (g: Pick<GameResult, "guesser" | "guesserEffort" | "guesserEffortSchedule">) =>
  formatGuesserKey(g.guesser, g.guesserEffort, g.guesserEffortSchedule);
const pairKey = (g: GameResult) => `${guesserArmKey(g)}|${g.target.id}`;
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export function spearman(a: number[], b: number[]): number | null {
  const n = a.length;
  if (n < 2) return null;
  const d2 = a.reduce((acc, r, i) => acc + (r - b[i]!) ** 2, 0);
  return 1 - (6 * d2) / (n * (n * n - 1));
}

// Compares two runs on the (guesser, effort/schedule, target) pairs both played. All trials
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
  const aByKey = new Map(aRows.map((r, i) => [formatGuesserKey(r.guesser, r.effort, r.effortSchedule), { r, rank: i + 1 }]));
  const ansCost = (gs: GameResult[], key: string) =>
    mean(scored(gs).filter((g) => guesserArmKey(g) === key).map((g) => g.usage.answerer.cost));

  const rows: GuesserComparison[] = [];
  bRows.forEach((br, i) => {
    const key = formatGuesserKey(br.guesser, br.effort, br.effortSchedule);
    const alt = aByKey.get(key);
    if (!alt) return;
    const ar = alt.r;
    rows.push({
      guesser: br.guesser,
      ...(br.effort !== undefined ? { effort: br.effort } : {}),
      ...(br.effortSchedule !== undefined ? { effortSchedule: br.effortSchedule } : {}),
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
        formatGuesserKey(r.guesser, r.effort, r.effortSchedule).padEnd(34),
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

// --- Paired effort-schedule report ---

export interface PerTurnCell {
  turn: number;
  cost: number;
  cumulativeCost: number;
  calls: number;
  reasoningTokens?: number;
}

export interface PairedArmTargetCell {
  arm: string;
  games: number;
  wins: number;
  winRate: number;
  outcome?: GameResult["outcome"];
  turnsUsed: number;
  penalizedTurns: number;
  guesserCost: number;
  totalCost: number;
  perTurn: PerTurnCell[];
}

export interface PairedTargetRow {
  targetId: string;
  title: string;
  category: string;
  arms: Record<string, PairedArmTargetCell>;
}

export interface PairedArmSummary {
  arm: string;
  targets: number;
  games: number;
  wins: number;
  winRate: number;
  avgTurns: number;
  avgTurnsUsed: number;
  avgTurnsOnWins: number | null;
  guesserCostPerGame: number;
  totalCostPerGame: number;
  guesserCostPerTurn: number;
  gamesWithTelemetry: number;
}

export interface PairedTurnArmStats {
  games: number;
  meanTurnCost: number;
  meanCumulativeCost: number;
  meanCalls: number;
  meanReasoningTokens?: number;
}

export interface PairedTurnRow {
  turn: number;
  byArm: Record<string, PairedTurnArmStats>;
}

export interface PairedPhaseArmStats {
  turnSamples: number;
  meanTurnCost: number;
  meanCalls: number;
}

export interface PairedPhaseRow {
  label: string;
  fromTurn: number;
  toTurn: number | null;
  byArm: Record<string, PairedPhaseArmStats>;
}

export interface PairedEffortReport {
  arms: string[];
  pairedTargets: number;
  totalTargetsSeen: number;
  skippedPartialTargets: number;
  errorsExcluded: number;
  summaries: PairedArmSummary[];
  targets: PairedTargetRow[];
  perTurn: PairedTurnRow[];
  phases: PairedPhaseRow[];
  warnings: string[];
}

function gamePerTurn(g: GameResult): PerTurnCell[] {
  const calls = g.guesserCalls;
  if (!calls?.length) return [];
  const cum = cumulativeByTurn(calls);
  const out: PerTurnCell[] = [];
  let prevCost = 0;
  let prevCalls = 0;
  let prevReasoning = 0;
  let prevHadReasoning = true;
  for (const row of cum) {
    const turnReasoning =
      row.reasoningTokens !== undefined && prevHadReasoning ? row.reasoningTokens - prevReasoning : undefined;
    out.push({
      turn: row.turn,
      cost: row.cost - prevCost,
      cumulativeCost: row.cost,
      calls: row.calls - prevCalls,
      ...(turnReasoning !== undefined ? { reasoningTokens: turnReasoning } : {}),
    });
    prevCost = row.cost;
    prevCalls = row.calls;
    if (row.reasoningTokens !== undefined && prevHadReasoning) {
      prevReasoning = row.reasoningTokens;
    } else {
      prevHadReasoning = false;
    }
  }
  return out;
}

function aggregatePerTurn(games: readonly GameResult[]): PerTurnCell[] {
  const byTurn = new Map<
    number,
    { costs: number[]; cums: number[]; calls: number[]; reasoning: number[]; allHaveReasoning: boolean }
  >();
  for (const g of games) {
    for (const c of gamePerTurn(g)) {
      let bucket = byTurn.get(c.turn);
      if (!bucket) {
        bucket = { costs: [], cums: [], calls: [], reasoning: [], allHaveReasoning: true };
        byTurn.set(c.turn, bucket);
      }
      bucket.costs.push(c.cost);
      bucket.cums.push(c.cumulativeCost);
      bucket.calls.push(c.calls);
      if (c.reasoningTokens === undefined) bucket.allHaveReasoning = false;
      else bucket.reasoning.push(c.reasoningTokens);
    }
  }
  return [...byTurn.keys()]
    .sort((a, b) => a - b)
    .map((turn) => {
      const b = byTurn.get(turn)!;
      return {
        turn,
        cost: mean(b.costs),
        cumulativeCost: mean(b.cums),
        calls: mean(b.calls),
        ...(b.allHaveReasoning && b.reasoning.length === b.costs.length
          ? { reasoningTokens: mean(b.reasoning) }
          : {}),
      };
    });
}

function inferArms(results: readonly GameResult[]): string[] {
  const seen = new Set(results.map(guesserArmKey));
  const effortRank = (arm: string): [string, number, string] => {
    try {
      const spec = parseBenchGuesserSpec(arm);
      if (spec.effortSchedule) return [spec.model, 100, formatEffortSchedule(spec.effortSchedule)];
      if (spec.effort) return [spec.model, REASONING_EFFORTS.indexOf(spec.effort), spec.effort];
      return [spec.model, -1, ""];
    } catch {
      return [arm, 200, arm];
    }
  };
  return [...seen].sort((a, b) => {
    const [am, ar, as] = effortRank(a);
    const [bm, br, bs] = effortRank(b);
    return am.localeCompare(bm) || ar - br || as.localeCompare(bs);
  });
}

// Combines results from a primary experiment run with an optional baseline run.
// For any (arm, targetId) present with scored games in primary, baseline games for that pair are omitted.
export function mergeResultsPreferPrimary(
  primary: readonly GameResult[],
  baseline: readonly GameResult[],
): GameResult[] {
  const primaryPairs = new Set(primary.filter((g) => g.outcome !== "error").map(pairKey));
  return [...primary, ...baseline.filter((g) => !primaryPairs.has(pairKey(g)))];
}

export function pairedEffortReport(
  results: readonly GameResult[],
  requestedArms?: readonly string[],
): PairedEffortReport {
  const arms = requestedArms?.length
    ? [...new Set(requestedArms.map((a) => formatBenchGuesserSpec(parseBenchGuesserSpec(a))))]
    : inferArms(results);
  const armSet = new Set(arms);

  let errorsExcluded = 0;
  const byTarget = new Map<string, { title: string; category: string; byArm: Map<string, GameResult[]> }>();
  for (const g of results) {
    const arm = guesserArmKey(g);
    if (!armSet.has(arm)) continue;
    if (g.outcome === "error") {
      errorsExcluded++;
      continue;
    }
    let entry = byTarget.get(g.target.id);
    if (!entry) {
      entry = { title: g.target.title, category: g.target.category, byArm: new Map() };
      byTarget.set(g.target.id, entry);
    }
    const list = entry.byArm.get(arm);
    if (list) list.push(g);
    else entry.byArm.set(arm, [g]);
  }

  const sharedIds = [...byTarget.keys()]
    .filter((id) => arms.length > 0 && arms.every((arm) => (byTarget.get(id)!.byArm.get(arm)?.length ?? 0) > 0))
    .sort((a, b) => a.localeCompare(b));

  const targets: PairedTargetRow[] = [];
  const pairedGamesByArm = new Map<string, GameResult[]>(arms.map((a) => [a, []]));

  for (const targetId of sharedIds) {
    const entry = byTarget.get(targetId)!;
    const armCells: Record<string, PairedArmTargetCell> = {};
    for (const arm of arms) {
      const gs = entry.byArm.get(arm)!;
      pairedGamesByArm.get(arm)!.push(...gs);
      const wins = gs.filter((g) => g.outcome === "won").length;
      armCells[arm] = {
        arm,
        games: gs.length,
        wins,
        winRate: wins / gs.length,
        ...(gs.length === 1 ? { outcome: gs[0]!.outcome } : {}),
        turnsUsed: mean(gs.map((g) => g.turnsUsed)),
        penalizedTurns: mean(gs.map((g) => penalizedTurns(g.outcome, g.turnsUsed, g.maxTurns ?? MAX_TURNS))),
        guesserCost: mean(gs.map((g) => g.usage.guesser.cost)),
        totalCost: mean(gs.map(gameCost)),
        perTurn: aggregatePerTurn(gs),
      };
    }
    targets.push({ targetId, title: entry.title, category: entry.category, arms: armCells });
  }

  const summaries: PairedArmSummary[] = arms.map((arm) => {
    const gs = pairedGamesByArm.get(arm) ?? [];
    const wins = gs.filter((g) => g.outcome === "won");
    const totalTurns = gs.reduce((acc, g) => acc + g.turnsUsed, 0);
    const totalGuesserCost = gs.reduce((acc, g) => acc + g.usage.guesser.cost, 0);
    return {
      arm,
      targets: sharedIds.length,
      games: gs.length,
      wins: wins.length,
      winRate: gs.length ? wins.length / gs.length : 0,
      avgTurns: gs.length
        ? mean(gs.map((g) => penalizedTurns(g.outcome, g.turnsUsed, g.maxTurns ?? MAX_TURNS)))
        : MAX_TURNS + 1,
      avgTurnsUsed: gs.length ? mean(gs.map((g) => g.turnsUsed)) : 0,
      avgTurnsOnWins: wins.length ? mean(wins.map((g) => g.turnsUsed)) : null,
      guesserCostPerGame: mean(gs.map((g) => g.usage.guesser.cost)),
      totalCostPerGame: mean(gs.map(gameCost)),
      guesserCostPerTurn: totalTurns > 0 ? totalGuesserCost / totalTurns : 0,
      gamesWithTelemetry: gs.filter((g) => (g.guesserCalls?.length ?? 0) > 0).length,
    };
  });

  // Per-turn guesser cost aggregated across paired games that recorded 0138 guesserCalls.
  const turnMap = new Map<
    number,
    Map<string, { costs: number[]; cums: number[]; calls: number[]; reasoning: number[]; allHaveReasoning: boolean }>
  >();
  for (const arm of arms) {
    for (const g of pairedGamesByArm.get(arm) ?? []) {
      for (const c of gamePerTurn(g)) {
        let armBuckets = turnMap.get(c.turn);
        if (!armBuckets) {
          armBuckets = new Map();
          turnMap.set(c.turn, armBuckets);
        }
        let bucket = armBuckets.get(arm);
        if (!bucket) {
          bucket = { costs: [], cums: [], calls: [], reasoning: [], allHaveReasoning: true };
          armBuckets.set(arm, bucket);
        }
        bucket.costs.push(c.cost);
        bucket.cums.push(c.cumulativeCost);
        bucket.calls.push(c.calls);
        if (c.reasoningTokens === undefined) bucket.allHaveReasoning = false;
        else bucket.reasoning.push(c.reasoningTokens);
      }
    }
  }

  const perTurn: PairedTurnRow[] = [...turnMap.keys()]
    .sort((a, b) => a - b)
    .map((turn) => {
      const armBuckets = turnMap.get(turn)!;
      const byArm: Record<string, PairedTurnArmStats> = {};
      for (const arm of arms) {
        const b = armBuckets.get(arm);
        if (!b || b.costs.length === 0) continue;
        byArm[arm] = {
          games: b.costs.length,
          meanTurnCost: mean(b.costs),
          meanCumulativeCost: mean(b.cums),
          meanCalls: mean(b.calls),
          ...(b.allHaveReasoning && b.reasoning.length === b.costs.length
            ? { meanReasoningTokens: mean(b.reasoning) }
            : {}),
        };
      }
      return { turn, byArm };
    });

  // Phase summary whenever any arm uses a turn-based schedule and telemetry is present.
  const switchTurns = new Set<number>();
  for (const arm of arms) {
    try {
      const spec = parseBenchGuesserSpec(arm);
      if (spec.effortSchedule) {
        for (const step of spec.effortSchedule.steps) switchTurns.add(step.fromTurn);
      }
    } catch {
      // Ignore unparseable custom arm labels.
    }
  }
  const phases: PairedPhaseRow[] = [];
  if (switchTurns.size > 0 && perTurn.length > 0) {
    const cuts = [...switchTurns].sort((a, b) => a - b);
    const bounds: Array<{ fromTurn: number; toTurn: number | null; label: string }> = [];
    let start = 1;
    for (const cut of cuts) {
      bounds.push({ fromTurn: start, toTurn: cut - 1, label: start === cut - 1 ? `turn ${start}` : `turns ${start}-${cut - 1}` });
      start = cut;
    }
    bounds.push({ fromTurn: start, toTurn: null, label: `turns ${start}+` });

    for (const b of bounds) {
      const byArm: Record<string, PairedPhaseArmStats> = {};
      for (const arm of arms) {
        const costs: number[] = [];
        const calls: number[] = [];
        for (const g of pairedGamesByArm.get(arm) ?? []) {
          for (const c of gamePerTurn(g)) {
            if (c.turn >= b.fromTurn && (b.toTurn === null || c.turn <= b.toTurn)) {
              costs.push(c.cost);
              calls.push(c.calls);
            }
          }
        }
        if (costs.length > 0) {
          byArm[arm] = { turnSamples: costs.length, meanTurnCost: mean(costs), meanCalls: mean(calls) };
        }
      }
      phases.push({ label: b.label, fromTurn: b.fromTurn, toTurn: b.toTurn, byArm });
    }
  }

  const warnings: string[] = [];
  const allPaired = [...pairedGamesByArm.values()].flat();
  const answerers = [...new Set(allPaired.map((g) => g.answerer))];
  if (answerers.length > 1) warnings.push(`answerer differs across paired games: ${answerers.join(", ")}`);
  const maxTurnVals = [...new Set(allPaired.map((g) => g.maxTurns ?? MAX_TURNS))].sort((a, b) => a - b);
  if (maxTurnVals.length > 1) warnings.push(`maxTurns differs across paired games: ${maxTurnVals.join(", ")}`);
  const revealVals = [...new Set(allPaired.map((g) => g.revealCategory))];
  if (revealVals.length > 1) warnings.push("revealCategory differs across paired games");

  return {
    arms,
    pairedTargets: sharedIds.length,
    totalTargetsSeen: byTarget.size,
    skippedPartialTargets: byTarget.size - sharedIds.length,
    errorsExcluded,
    summaries,
    targets,
    perTurn,
    phases,
    warnings,
  };
}

function shortArmLabels(arms: readonly string[]): Record<string, string> {
  const models = new Set<string>();
  const parsed = arms.map((arm) => {
    try {
      const spec = parseBenchGuesserSpec(arm);
      models.add(spec.model);
      return { arm, spec };
    } catch {
      models.add(arm);
      return { arm, spec: null };
    }
  });
  const sharedModel = models.size === 1;
  const labels: Record<string, string> = {};
  for (const { arm, spec } of parsed) {
    if (sharedModel && spec) {
      labels[arm] = spec.effortSchedule
        ? formatEffortSchedule(spec.effortSchedule)
        : (spec.effort ?? "(default)");
    } else {
      labels[arm] = arm;
    }
  }
  return labels;
}

export function formatPairedEffortReport(report: PairedEffortReport): string[] {
  const totalScored = report.summaries.reduce((acc, s) => acc + s.games, 0);
  const lines = [
    `paired effort report: ${report.pairedTargets} shared target(s) across ${report.arms.length} arm(s) (${totalScored} scored games)`,
  ];
  if (report.skippedPartialTargets > 0 || report.errorsExcluded > 0) {
    const notes: string[] = [];
    if (report.skippedPartialTargets > 0) notes.push(`${report.skippedPartialTargets} partial target(s) excluded`);
    if (report.errorsExcluded > 0) notes.push(`${report.errorsExcluded} errored game(s) excluded`);
    lines.push(`note: ${notes.join(", ")}`);
  }
  if (report.pairedTargets === 0) {
    lines.push("no targets have scored games across all requested arms yet");
    for (const w of report.warnings) lines.push(`warning: ${w}`);
    return lines;
  }

  const armWidth = Math.max(20, ...report.arms.map((a) => a.length));
  lines.push(
    "",
    "summary (paired targets):",
    `${"arm".padEnd(armWidth)}  ${"wins".padStart(7)}  ${"win%".padStart(4)}  ${"turns".padStart(5)}  ${"guesser $".padStart(9)}  ${"total $".padStart(8)}  ${"$/turn".padStart(7)}  telemetry`,
  );
  for (const s of report.summaries) {
    lines.push(
      [
        s.arm.padEnd(armWidth),
        `${s.wins}/${s.games}`.padStart(7),
        pct(s.winRate),
        s.avgTurns.toFixed(1).padStart(5),
        `$${s.guesserCostPerGame.toFixed(4)}`.padStart(9),
        `$${s.totalCostPerGame.toFixed(4)}`.padStart(8),
        `$${s.guesserCostPerTurn.toFixed(4)}`.padStart(7),
        `${s.gamesWithTelemetry}/${s.games}`,
      ].join("  "),
    );
  }

  const labels = shortArmLabels(report.arms);
  const targetWidth = Math.max(16, ...report.targets.map((t) => t.targetId.length));
  const colWidth = Math.max(22, ...report.arms.map((a) => labels[a]!.length));
  lines.push(
    "",
    "per target (outcome  turns  guesser/total $):",
    `${"target".padEnd(targetWidth)}  ${report.arms.map((a) => labels[a]!.padEnd(colWidth)).join("  ")}`,
  );
  for (const row of report.targets) {
    const cells = report.arms.map((arm) => {
      const c = row.arms[arm]!;
      const tag =
        c.games === 1
          ? c.outcome === "won"
            ? "W"
            : c.outcome === "forfeit"
              ? "F"
              : "L"
          : `${c.wins}/${c.games}`;
      const turns = Number.isInteger(c.turnsUsed) ? `${c.turnsUsed}t` : `${c.turnsUsed.toFixed(1)}t`;
      return `${tag.padEnd(3)} ${turns.padStart(5)} $${c.guesserCost.toFixed(3)}/$${c.totalCost.toFixed(3)}`.padEnd(colWidth);
    });
    lines.push(`${row.targetId.padEnd(targetWidth)}  ${cells.join("  ")}`);
  }

  if (report.phases.length > 0) {
    const phaseColWidth = Math.max(18, ...report.arms.map((a) => labels[a]!.length));
    lines.push(
      "",
      "guesser $/turn by schedule phase (from guesserCalls):",
      `${"phase".padEnd(12)}  ${report.arms.map((a) => labels[a]!.padEnd(phaseColWidth)).join("  ")}`,
    );
    for (const p of report.phases) {
      const cells = report.arms.map((arm) => {
        const st = p.byArm[arm];
        if (!st) return "n/a".padEnd(phaseColWidth);
        return `$${st.meanTurnCost.toFixed(4)}/t (n=${st.turnSamples})`.padEnd(phaseColWidth);
      });
      lines.push(`${p.label.padEnd(12)}  ${cells.join("  ")}`);
    }
  }

  if (report.perTurn.length > 0) {
    const turnColWidth = Math.max(22, ...report.arms.map((a) => labels[a]!.length));
    lines.push(
      "",
      "per-turn guesser cost (turn $ / cum $, n games):",
      `${"turn".padEnd(4)}  ${report.arms.map((a) => labels[a]!.padEnd(turnColWidth)).join("  ")}`,
    );
    for (const row of report.perTurn) {
      const cells = report.arms.map((arm) => {
        const st = row.byArm[arm];
        if (!st) return "-".padEnd(turnColWidth);
        return `$${st.meanTurnCost.toFixed(4)}/$${st.meanCumulativeCost.toFixed(4)} (${st.games})`.padEnd(turnColWidth);
      });
      lines.push(`${`T${row.turn}`.padEnd(4)}  ${cells.join("  ")}`);
    }
  } else {
    lines.push("", "per-turn guesser cost: unavailable (no paired games have guesserCalls telemetry)");
  }

  for (const w of report.warnings) lines.push(`warning: ${w}`);
  return lines;
}

// --- Dry-run cost estimation from Season 4 results / leaderboard ---

export interface EffortCostProfile {
  model: string;
  effort: ReasoningEffort;
  games: number;
  meanTurns: number;
  guesserCostPerGame: number;
  guesserCostPerTurn: number;
  guesserStandardCostPerTurn?: number;
  otherCostPerTurn: number;
  perTurnGuesserCost?: Record<number, number>;
  turnSamples?: number[];
}

export interface CostBaseline {
  source: string;
  profiles: Map<string, EffortCostProfile>;
  defaultTargetCount?: number;
}

export interface PhaseEstimate {
  effort: ReasoningEffort;
  expectedTurns: number;
  guesserCostPerTurn: number;
  guesserStandardCostPerTurn?: number;
  phaseGuesserCost: number;
}

export interface ArmCostEstimate {
  arm: string;
  model: string;
  effort?: ReasoningEffort;
  effortSchedule?: string;
  games: number;
  expectedTurns: number | null;
  guesserCostPerGame: number | null;
  guesserStandardCostPerGame: number | null;
  otherCostPerGame: number | null;
  totalCostPerGame: number | null;
  totalBilled: number | null;
  totalStandard: number | null;
  phases: PhaseEstimate[];
  missingEfforts: ReasoningEffort[];
  usedPerTurnTelemetry: boolean;
}

export interface RunCostEstimate {
  source: string;
  arms: ArmCostEstimate[];
  totalPendingGames: number;
  totalBilled: number;
  totalStandard: number | null;
  unknownArms: number;
  projectionTargets?: number;
}

export function costBaselineFromResults(results: readonly GameResult[], source: string): CostBaseline {
  const groups = new Map<string, GameResult[]>();
  for (const g of results) {
    if (g.outcome === "error" || !g.guesserEffort || g.guesserEffortSchedule) continue;
    const key = formatGuesserKey(g.guesser, g.guesserEffort);
    const list = groups.get(key);
    if (list) list.push(g);
    else groups.set(key, [g]);
  }
  const profiles = new Map<string, EffortCostProfile>();
  const targetIds = new Set<string>();
  for (const [key, gs] of groups) {
    const first = gs[0]!;
    for (const g of gs) targetIds.add(g.target.id);
    const totalTurns = gs.reduce((acc, g) => acc + g.turnsUsed, 0);
    const totalGuesserCost = gs.reduce((acc, g) => acc + g.usage.guesser.cost, 0);
    const totalStandardCost = gs.reduce((acc, g) => acc + guesserStandardCost(g), 0);
    const totalOtherCost = gs.reduce((acc, g) => acc + g.usage.answerer.cost + g.usage.judge.cost, 0);
    const perTurnBuckets = new Map<number, number[]>();
    for (const g of gs) {
      for (const c of gamePerTurn(g)) {
        const list = perTurnBuckets.get(c.turn);
        if (list) list.push(c.cost);
        else perTurnBuckets.set(c.turn, [c.cost]);
      }
    }
    const perTurnGuesserCost =
      perTurnBuckets.size > 0
        ? Object.fromEntries([...perTurnBuckets.entries()].map(([t, cs]) => [t, mean(cs)]))
        : undefined;
    profiles.set(key, {
      model: first.guesser,
      effort: first.guesserEffort!,
      games: gs.length,
      meanTurns: totalTurns / gs.length,
      guesserCostPerGame: totalGuesserCost / gs.length,
      guesserCostPerTurn: totalTurns > 0 ? totalGuesserCost / totalTurns : 0,
      guesserStandardCostPerTurn: totalTurns > 0 ? totalStandardCost / totalTurns : 0,
      otherCostPerTurn: totalTurns > 0 ? totalOtherCost / totalTurns : 0,
      ...(perTurnGuesserCost ? { perTurnGuesserCost } : {}),
      turnSamples: gs.map((g) => g.turnsUsed),
    });
  }
  return { source, profiles, ...(targetIds.size > 0 ? { defaultTargetCount: targetIds.size } : {}) };
}

export function costBaselineFromLeaderboard(
  data: { privateTargets?: number; targets?: number; rows: readonly LeaderboardRow[] },
  source: string,
): CostBaseline {
  const profiles = new Map<string, EffortCostProfile>();
  for (const row of data.rows) {
    if (!row.effort || row.effortSchedule || row.games <= 0) continue;
    let meanTurns: number;
    if (row.avgTurnsOnWins !== null && row.forfeits === 0) {
      const losses = Math.max(0, row.games - row.wins);
      meanTurns = (row.wins * row.avgTurnsOnWins + losses * MAX_TURNS) / row.games;
    } else {
      meanTurns = Math.min(MAX_TURNS, row.avgTurns);
    }
    const otherPerGame = Math.max(0, row.costPerGame - row.guesserCostPerGame);
    profiles.set(formatGuesserKey(row.guesser, row.effort), {
      model: row.guesser,
      effort: row.effort,
      games: row.games,
      meanTurns,
      guesserCostPerGame: row.guesserCostPerGame,
      guesserCostPerTurn: meanTurns > 0 ? row.guesserCostPerGame / meanTurns : 0,
      guesserStandardCostPerTurn: meanTurns > 0 ? row.guesserStandardCostPerGame / meanTurns : 0,
      otherCostPerTurn: meanTurns > 0 ? otherPerGame / meanTurns : 0,
    });
  }
  const defaultTargetCount = data.privateTargets ?? data.targets;
  return { source, profiles, ...(defaultTargetCount ? { defaultTargetCount } : {}) };
}

function scheduleDistinctEfforts(schedule: EffortSchedule): ReasoningEffort[] {
  const seen = new Set<ReasoningEffort>([schedule.initial]);
  for (const s of schedule.steps) seen.add(s.effort);
  return [...seen];
}

function allocateContinuousTurns(schedule: EffortSchedule, expectedTurns: number): Array<{ effort: ReasoningEffort; turns: number }> {
  const phases: Array<{ effort: ReasoningEffort; from: number; to: number | null }> = [];
  let start = 1;
  let current = schedule.initial;
  for (const step of schedule.steps) {
    phases.push({ effort: current, from: start, to: step.fromTurn - 1 });
    start = step.fromTurn;
    current = step.effort;
  }
  phases.push({ effort: current, from: start, to: null });

  return phases.map((p) => {
    const upper = p.to === null ? expectedTurns : Math.min(expectedTurns, p.to);
    const turns = Math.max(0, upper - (p.from - 1));
    return { effort: p.effort, turns };
  });
}

export function estimateArmCost(
  spec: BenchGuesserSpec,
  games: number,
  baseline: CostBaseline,
  maxTurns = MAX_TURNS,
): ArmCostEstimate {
  const schedule = spec.effortSchedule ? normalizeEffortSchedule(spec.effortSchedule) : undefined;
  const scheduleStr = schedule ? formatEffortSchedule(schedule) : undefined;
  const arm = formatBenchGuesserSpec({ model: spec.model, effort: spec.effort, ...(schedule ? { effortSchedule: schedule } : {}) });

  if (!schedule) {
    if (!spec.effort) {
      return {
        arm,
        model: spec.model,
        games,
        expectedTurns: null,
        guesserCostPerGame: null,
        guesserStandardCostPerGame: null,
        otherCostPerGame: null,
        totalCostPerGame: null,
        totalBilled: null,
        totalStandard: null,
        phases: [],
        missingEfforts: [],
        usedPerTurnTelemetry: false,
      };
    }
    const profile = baseline.profiles.get(formatGuesserKey(spec.model, spec.effort));
    if (!profile) {
      return {
        arm,
        model: spec.model,
        effort: spec.effort,
        games,
        expectedTurns: null,
        guesserCostPerGame: null,
        guesserStandardCostPerGame: null,
        otherCostPerGame: null,
        totalCostPerGame: null,
        totalBilled: null,
        totalStandard: null,
        phases: [],
        missingEfforts: [spec.effort],
        usedPerTurnTelemetry: false,
      };
    }
    const expectedTurns = Math.min(maxTurns, profile.meanTurns);
    const scale = profile.meanTurns > 0 ? expectedTurns / profile.meanTurns : 1;
    const guesserCostPerGame = profile.guesserCostPerGame * scale;
    const guesserStandardCostPerGame =
      profile.guesserStandardCostPerTurn !== undefined ? profile.guesserStandardCostPerTurn * expectedTurns : null;
    const otherCostPerGame = profile.otherCostPerTurn * expectedTurns;
    const totalCostPerGame = guesserCostPerGame + otherCostPerGame;
    return {
      arm,
      model: spec.model,
      effort: spec.effort,
      games,
      expectedTurns,
      guesserCostPerGame,
      guesserStandardCostPerGame,
      otherCostPerGame,
      totalCostPerGame,
      totalBilled: totalCostPerGame * games,
      totalStandard: guesserStandardCostPerGame !== null ? (guesserStandardCostPerGame + otherCostPerGame) * games : null,
      phases: [
        {
          effort: spec.effort,
          expectedTurns,
          guesserCostPerTurn: profile.guesserCostPerTurn,
          ...(profile.guesserStandardCostPerTurn !== undefined
            ? { guesserStandardCostPerTurn: profile.guesserStandardCostPerTurn }
            : {}),
          phaseGuesserCost: guesserCostPerGame,
        },
      ],
      missingEfforts: [],
      usedPerTurnTelemetry: Boolean(profile.perTurnGuesserCost),
    };
  }

  const distinctEfforts = scheduleDistinctEfforts(schedule);
  const profiles = new Map<ReasoningEffort, EffortCostProfile>();
  const missingEfforts: ReasoningEffort[] = [];
  for (const e of distinctEfforts) {
    const p = baseline.profiles.get(formatGuesserKey(spec.model, e));
    if (p) profiles.set(e, p);
    else missingEfforts.push(e);
  }
  if (missingEfforts.length > 0) {
    return {
      arm,
      model: spec.model,
      effortSchedule: scheduleStr,
      games,
      expectedTurns: null,
      guesserCostPerGame: null,
      guesserStandardCostPerGame: null,
      otherCostPerGame: null,
      totalCostPerGame: null,
      totalBilled: null,
      totalStandard: null,
      phases: [],
      missingEfforts,
      usedPerTurnTelemetry: false,
    };
  }

  const allHaveSamples = distinctEfforts.every((e) => (profiles.get(e)!.turnSamples?.length ?? 0) > 0);
  const usedPerTurnTelemetry = distinctEfforts.some((e) => Boolean(profiles.get(e)!.perTurnGuesserCost));
  const allHaveStandard = distinctEfforts.every((e) => profiles.get(e)!.guesserStandardCostPerTurn !== undefined);

  if (allHaveSamples) {
    // Average across observed game lengths of the constituent efforts (weighted equally per effort).
    let expectedTurns = 0;
    let guesserCostPerGame = 0;
    let guesserStandardCostPerGame = 0;
    let otherCostPerGame = 0;
    const phaseTurnsAcc = new Map<ReasoningEffort, number>();
    const phaseCostAcc = new Map<ReasoningEffort, number>();
    const effortWeight = 1 / distinctEfforts.length;

    for (const srcEffort of distinctEfforts) {
      const samples = profiles.get(srcEffort)!.turnSamples!;
      const sampleWeight = effortWeight / samples.length;
      for (const rawT of samples) {
        const T = Math.min(maxTurns, rawT);
        expectedTurns += T * sampleWeight;
        for (let t = 1; t <= T; t++) {
          const e = resolveScheduledEffort(schedule, t);
          const p = profiles.get(e)!;
          const turnCost = p.perTurnGuesserCost?.[t] ?? p.guesserCostPerTurn;
          guesserCostPerGame += turnCost * sampleWeight;
          if (allHaveStandard) guesserStandardCostPerGame += p.guesserStandardCostPerTurn! * sampleWeight;
          otherCostPerGame += p.otherCostPerTurn * sampleWeight;
          phaseTurnsAcc.set(e, (phaseTurnsAcc.get(e) ?? 0) + sampleWeight);
          phaseCostAcc.set(e, (phaseCostAcc.get(e) ?? 0) + turnCost * sampleWeight);
        }
      }
    }

    const phases: PhaseEstimate[] = distinctEfforts.map((e) => {
      const p = profiles.get(e)!;
      const turns = phaseTurnsAcc.get(e) ?? 0;
      const cost = phaseCostAcc.get(e) ?? 0;
      return {
        effort: e,
        expectedTurns: turns,
        guesserCostPerTurn: turns > 0 ? cost / turns : p.guesserCostPerTurn,
        ...(p.guesserStandardCostPerTurn !== undefined
          ? { guesserStandardCostPerTurn: p.guesserStandardCostPerTurn }
          : {}),
        phaseGuesserCost: cost,
      };
    });
    const totalCostPerGame = guesserCostPerGame + otherCostPerGame;
    return {
      arm,
      model: spec.model,
      effortSchedule: scheduleStr,
      games,
      expectedTurns,
      guesserCostPerGame,
      guesserStandardCostPerGame: allHaveStandard ? guesserStandardCostPerGame : null,
      otherCostPerGame,
      totalCostPerGame,
      totalBilled: totalCostPerGame * games,
      totalStandard: allHaveStandard ? (guesserStandardCostPerGame + otherCostPerGame) * games : null,
      phases,
      missingEfforts: [],
      usedPerTurnTelemetry,
    };
  }

  // Leaderboard-summary fallback: flat $/turn per effort applied across expected game length.
  const expectedTurns = Math.min(maxTurns, mean(distinctEfforts.map((e) => profiles.get(e)!.meanTurns)));
  const allocated = allocateContinuousTurns(schedule, expectedTurns);
  let guesserCostPerGame = 0;
  let guesserStandardCostPerGame = 0;
  let otherCostPerGame = 0;
  const phases: PhaseEstimate[] = allocated.map(({ effort, turns }) => {
    const p = profiles.get(effort)!;
    const phaseGuesserCost = turns * p.guesserCostPerTurn;
    guesserCostPerGame += phaseGuesserCost;
    if (allHaveStandard) guesserStandardCostPerGame += turns * p.guesserStandardCostPerTurn!;
    otherCostPerGame += turns * p.otherCostPerTurn;
    return {
      effort,
      expectedTurns: turns,
      guesserCostPerTurn: p.guesserCostPerTurn,
      ...(p.guesserStandardCostPerTurn !== undefined
        ? { guesserStandardCostPerTurn: p.guesserStandardCostPerTurn }
        : {}),
      phaseGuesserCost,
    };
  });
  const totalCostPerGame = guesserCostPerGame + otherCostPerGame;
  return {
    arm,
    model: spec.model,
    effortSchedule: scheduleStr,
    games,
    expectedTurns,
    guesserCostPerGame,
    guesserStandardCostPerGame: allHaveStandard ? guesserStandardCostPerGame : null,
    otherCostPerGame,
    totalCostPerGame,
    totalBilled: totalCostPerGame * games,
    totalStandard: allHaveStandard ? (guesserStandardCostPerGame + otherCostPerGame) * games : null,
    phases,
    missingEfforts: [],
    usedPerTurnTelemetry: false,
  };
}

export function estimateRunCost(
  pending: readonly Job[],
  baseline: CostBaseline,
  opts: {
    armSpecs?: readonly BenchGuesserSpec[];
    trials?: number;
    maxTurns?: number;
    projectionTargets?: number;
  } = {},
): RunCostEstimate {
  const maxTurns = opts.maxTurns ?? MAX_TURNS;
  const counts = new Map<string, { spec: BenchGuesserSpec; games: number }>();
  if (opts.armSpecs) {
    for (const spec of opts.armSpecs) {
      const key = formatBenchGuesserSpec(spec);
      if (!counts.has(key)) counts.set(key, { spec, games: 0 });
    }
  }
  for (const job of pending) {
    const key = jobGuesserKey(job);
    const existing = counts.get(key);
    if (existing) {
      existing.games += 1;
    } else {
      counts.set(key, {
        spec: {
          model: job.guesser,
          ...(job.effort !== undefined ? { effort: job.effort } : {}),
          ...(job.effortSchedule !== undefined ? { effortSchedule: normalizeEffortSchedule(job.effortSchedule) } : {}),
        },
        games: 1,
      });
    }
  }

  const useProjection = pending.length === 0 && (opts.projectionTargets ?? 0) > 0;
  const projectedGamesPerArm = useProjection ? opts.projectionTargets! * (opts.trials ?? 1) : 0;

  const arms = [...counts.values()].map(({ spec, games }) =>
    estimateArmCost(spec, useProjection ? projectedGamesPerArm : games, baseline, maxTurns),
  );
  const knownBilled = arms.filter((a) => a.totalBilled !== null);
  const allHaveStandard = arms.length > 0 && arms.every((a) => a.totalStandard !== null);
  return {
    source: baseline.source,
    arms,
    totalPendingGames: pending.length,
    totalBilled: knownBilled.reduce((acc, a) => acc + a.totalBilled!, 0),
    totalStandard: allHaveStandard ? arms.reduce((acc, a) => acc + a.totalStandard!, 0) : null,
    unknownArms: arms.length - knownBilled.length,
    ...(useProjection ? { projectionTargets: opts.projectionTargets } : {}),
  };
}

export function formatDryRun(opts: {
  run: string;
  totalJobs: number;
  pendingJobs: readonly Job[];
  estimate: RunCostEstimate;
  trials: number;
  answerer: string;
  routeSummary: string;
  budget?: number;
  maxTurns?: number;
}): string[] {
  const skipped = opts.totalJobs - opts.pendingJobs.length;
  const lines = [
    `dry run: run ${opts.run}, ${opts.pendingJobs.length}/${opts.totalJobs} pending game(s)${skipped > 0 ? ` (${skipped} already done)` : ""}, trials ${opts.trials}, answerer ${opts.answerer}`,
    `routes: ${opts.routeSummary}`,
    `cost basis: ${opts.estimate.source}`,
  ];
  if (opts.maxTurns !== undefined && opts.maxTurns !== MAX_TURNS) {
    lines.push(`maxTurns: ${opts.maxTurns}`);
  }

  lines.push("", "jobs:");
  if (opts.pendingJobs.length === 0) {
    if (opts.totalJobs === 0) {
      lines.push(
        opts.estimate.projectionTargets
          ? `  (no targets loaded locally; showing per-game & ${opts.estimate.projectionTargets}-target × ${opts.trials}-trial projection)`
          : "  (no targets loaded)",
      );
    } else {
      lines.push("  (all jobs already completed)");
    }
  } else {
    for (const j of opts.pendingJobs) {
      lines.push(`  ${jobGameId(j)}  (${jobGuesserKey(j)}  target=${j.target.id}  t${j.trial})`);
    }
  }

  const armWidth = Math.max(30, ...opts.estimate.arms.map((a) => a.arm.length));
  const countLabel = opts.estimate.projectionTargets ? "proj" : "games";
  lines.push(
    "",
    `cost estimate (${opts.estimate.projectionTargets ? `projected for ${opts.estimate.projectionTargets} targets × ${opts.trials} trial(s)` : "pending jobs"}):`,
    `  ${"arm".padEnd(armWidth)}  ${countLabel.padStart(5)}  ${"turns".padStart(5)}  ${"guesser $".padStart(9)}  ${"total $".padStart(8)}  ${"est total".padStart(9)}  breakdown`,
  );
  for (const a of opts.estimate.arms) {
    if (a.totalCostPerGame === null || a.expectedTurns === null || a.guesserCostPerGame === null || a.totalBilled === null) {
      const reason = a.missingEfforts.length ? `missing baseline for ${a.missingEfforts.join(", ")}` : "no baseline";
      lines.push(`  ${a.arm.padEnd(armWidth)}  ${String(a.games).padStart(5)}  ${"-".padStart(5)}  ${"-".padStart(9)}  ${"-".padStart(8)}  ${"n/a".padStart(9)}  ${reason}`);
      continue;
    }
    const breakdown = a.phases
      .map((p) => `${p.effort} $${p.guesserCostPerTurn.toFixed(4)}/t × ${p.expectedTurns.toFixed(1)}t`)
      .join(" + ");
    lines.push(
      `  ${a.arm.padEnd(armWidth)}  ${String(a.games).padStart(5)}  ${a.expectedTurns.toFixed(1).padStart(5)}  ${`$${a.guesserCostPerGame.toFixed(4)}`.padStart(9)}  ${`$${a.totalCostPerGame.toFixed(4)}`.padStart(8)}  ${`$${a.totalBilled.toFixed(2)}`.padStart(9)}  ${breakdown}`,
    );
  }
  const unknownNote = opts.estimate.unknownArms > 0 ? ` (excludes ${opts.estimate.unknownArms} arm(s) without baseline)` : "";
  const stdNote =
    opts.estimate.totalStandard !== null && Math.abs(opts.estimate.totalStandard - opts.estimate.totalBilled) > 0.01
      ? ` | at standard non-flex list prices: ~$${opts.estimate.totalStandard.toFixed(2)}`
      : "";
  lines.push(`  total: ~$${opts.estimate.totalBilled.toFixed(2)} billed${stdNote}${unknownNote}`);
  if (opts.budget !== undefined && opts.budget > 0) {
    const verdict =
      opts.estimate.totalBilled <= opts.budget
        ? `within --budget $${opts.budget}`
        : `exceeds --budget $${opts.budget} (consider --budget ${Math.ceil(opts.estimate.totalBilled * 1.25)} or --stratify)`;
    lines.push(`  budget check: ${verdict}`);
  }
  return lines;
}
