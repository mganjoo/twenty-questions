import type { HumanCandidate } from "./human";
import {
  AI_BUCKETS,
  ALL_BUCKETS,
  type AiBucket,
  type AnswererEvalCase,
  BUCKET_WEIGHTS,
  DEFAULT_SEED,
  type EvalBucket,
  type ExtractedTurn,
  type SemanticCluster,
} from "./types";

/** Deterministic 32-bit FNV-1a hash seeded with `seed` for reproducible tie-breaking. */
export function seededHash(seed: number, key: string): number {
  let h = (2166136261 ^ (seed | 0)) >>> 0;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Computes integer per-bucket quotas summing to `Math.min(totalCount, sum(available))`
 * using proportional water-filling + largest-remainder tie-breaking.
 * Any shortfall in a bucket with fewer available items than its ideal share is
 * redistributed proportionally across buckets that still have surplus items.
 */
export function computeBucketQuotas(
  totalCount: number,
  available: Record<EvalBucket, number>,
  weights: Record<EvalBucket, number> = BUCKET_WEIGHTS,
): Record<EvalBucket, number> {
  const quotas: Record<EvalBucket, number> = {
    simple_factual: 0,
    nuance_trap: 0,
    absence_negative: 0,
    compound_or: 0,
    context_followup: 0,
    human_shorthand_invalid: 0,
  };

  const totalAvail = ALL_BUCKETS.reduce((sum, b) => sum + Math.max(0, available[b]), 0);
  const targetTotal = Math.min(Math.max(0, Math.floor(totalCount)), totalAvail);
  if (targetTotal === 0) return quotas;

  let assigned = 0;
  while (assigned < targetTotal) {
    const eligible = ALL_BUCKETS.filter((b) => quotas[b] < available[b]);
    if (eligible.length === 0) break;

    const remaining = targetTotal - assigned;
    const totalWeight = eligible.reduce((sum, b) => sum + weights[b], 0);
    if (totalWeight <= 0) break;

    const rawExtras = new Map<EvalBucket, number>();
    let cappedAny = false;
    let floorAdded = 0;

    for (const b of eligible) {
      const cap = available[b] - quotas[b];
      const exact = (remaining * weights[b]) / totalWeight;
      const whole = Math.floor(exact);
      if (whole >= cap) {
        quotas[b] += cap;
        assigned += cap;
        floorAdded += cap;
        cappedAny = true;
      } else {
        quotas[b] += whole;
        assigned += whole;
        floorAdded += whole;
        rawExtras.set(b, exact - whole);
      }
    }

    if (cappedAny && assigned < targetTotal) {
      // Shortfall occurred; loop to redistribute proportionally among remaining eligible buckets.
      continue;
    }

    if (assigned < targetTotal) {
      const stillEligible = eligible.filter((b) => quotas[b] < available[b]);
      stillEligible.sort((a, b) => {
        const remDiff = (rawExtras.get(b) ?? 0) - (rawExtras.get(a) ?? 0);
        if (Math.abs(remDiff) > 1e-12) return remDiff;
        const wDiff = weights[b] - weights[a];
        if (Math.abs(wDiff) > 1e-12) return wDiff;
        return ALL_BUCKETS.indexOf(a) - ALL_BUCKETS.indexOf(b);
      });
      for (const b of stillEligible) {
        if (assigned >= targetTotal) break;
        quotas[b]++;
        assigned++;
      }
    }

    if (floorAdded === 0 && assigned < targetTotal) break;
  }

  return quotas;
}

/**
 * Priority tier within an AI bucket:
 * - 3: hard yes/no disagreement
 * - 2: soft disagreement or non-zero not_sure rate
 * - 1: unanimous agreement with zero not_sure
 */
export function clusterPriorityTier(cluster: Pick<SemanticCluster, "disagreement" | "notSureRate">): number {
  if (cluster.disagreement === "hard") return 3;
  if (cluster.disagreement === "soft" || cluster.notSureRate > 0) return 2;
  return 1;
}

/**
 * Picks a single representative turn from a semantic cluster for `cases.json`.
 * For `context_followup`, prefers turns with non-empty prior `history`.
 * Always strips any non-{q, a} fields from `history` for prod parity.
 */
export function pickRepresentativeTurn(cluster: SemanticCluster, bucket: AiBucket): ExtractedTurn {
  let pool = cluster.turns;
  if (bucket === "context_followup") {
    const withHistory = pool.filter((t) => t.history.length > 0);
    if (withHistory.length > 0) pool = withHistory;
  }
  const canonicalMatches = pool.filter((t) => t.question.trim() === cluster.canonical);
  if (canonicalMatches.length > 0) pool = canonicalMatches;

  return [...pool].sort((a, b) => {
    const distA = Math.abs(a.turn - cluster.avgTurn);
    const distB = Math.abs(b.turn - cluster.avgTurn);
    if (Math.abs(distA - distB) > 1e-9) return distA - distB;
    if (b.turn !== a.turn) return b.turn - a.turn;
    if (a.run !== b.run) return a.run.localeCompare(b.run);
    return a.gameId.localeCompare(b.gameId);
  })[0]!;
}

export interface StratifiedSampleOptions {
  aiClusters: readonly SemanticCluster[];
  humanCandidates: readonly HumanCandidate[];
  count: number;
  seed?: number;
  weights?: Record<EvalBucket, number>;
}

export interface StratifiedSampleResult {
  cases: AnswererEvalCase[];
  quotas: Record<EvalBucket, number>;
  bucketCounts: Record<EvalBucket, number>;
}

/**
 * Builds the frozen stratified `cases.json` dataset:
 * - Strictly 1 entry per semantic cluster (no duplicate cluster IDs)
 * - Balanced across the 6 buckets (with shortfall redistribution if a bucket has fewer candidates)
 * - Within AI buckets, oversamples hard yes/no disagreement -> soft/not_sure -> higher avgTurn,
 *   while spreading across targets & categories so no single target dominates
 * - Strictly stores `{ q, a }` only in `history` (prod parity)
 */
export function sampleStratifiedCases(opts: StratifiedSampleOptions): StratifiedSampleResult {
  const seed = opts.seed ?? DEFAULT_SEED;
  const weights = opts.weights ?? BUCKET_WEIGHTS;

  const aiByBucket: Record<AiBucket, SemanticCluster[]> = {
    simple_factual: [],
    nuance_trap: [],
    absence_negative: [],
    compound_or: [],
    context_followup: [],
  };

  for (const c of opts.aiClusters) {
    const bucket = c.bucket ?? "simple_factual";
    aiByBucket[bucket].push(c);
  }

  const available: Record<EvalBucket, number> = {
    simple_factual: aiByBucket.simple_factual.length,
    nuance_trap: aiByBucket.nuance_trap.length,
    absence_negative: aiByBucket.absence_negative.length,
    compound_or: aiByBucket.compound_or.length,
    context_followup: aiByBucket.context_followup.length,
    human_shorthand_invalid: opts.humanCandidates.length,
  };

  const quotas = computeBucketQuotas(opts.count, available, weights);

  const pickedAi: Array<{ bucket: AiBucket; cluster: SemanticCluster }> = [];
  const globalTargetCounts = new Map<string, number>();
  const globalCategoryCounts = new Map<string, number>();
  const bucketTargetCounts: Record<AiBucket, Map<string, number>> = {
    simple_factual: new Map(),
    nuance_trap: new Map(),
    absence_negative: new Map(),
    compound_or: new Map(),
    context_followup: new Map(),
  };
  const bucketCategoryCounts: Record<AiBucket, Map<string, number>> = {
    simple_factual: new Map(),
    nuance_trap: new Map(),
    absence_negative: new Map(),
    compound_or: new Map(),
    context_followup: new Map(),
  };
  const bucketPickedCount: Record<AiBucket, number> = {
    simple_factual: 0,
    nuance_trap: 0,
    absence_negative: 0,
    compound_or: 0,
    context_followup: 0,
  };

  const aiTotalQuota = AI_BUCKETS.reduce((sum, b) => sum + quotas[b], 0);
  const uniqueAiTargets = new Set(opts.aiClusters.map((c) => c.target.id)).size;
  // Soft cap prevents a single target with many disagreement clusters from monopolizing the dataset.
  const softTargetCap = uniqueAiTargets > 0 ? Math.max(1, Math.ceil(aiTotalQuota / uniqueAiTargets) + 1) : aiTotalQuota;

  const remainingByBucket: Record<AiBucket, SemanticCluster[]> = {
    simple_factual: [...aiByBucket.simple_factual],
    nuance_trap: [...aiByBucket.nuance_trap],
    absence_negative: [...aiByBucket.absence_negative],
    compound_or: [...aiByBucket.compound_or],
    context_followup: [...aiByBucket.context_followup],
  };

  // Round-robin across AI buckets so each bucket shares global target/category diversity equally.
  while (pickedAi.length < aiTotalQuota) {
    let progressed = false;
    for (const bucket of AI_BUCKETS) {
      if (bucketPickedCount[bucket] >= quotas[bucket]) continue;
      const pool = remainingByBucket[bucket];
      if (pool.length === 0) continue;

      const bTargets = bucketTargetCounts[bucket];
      const bCategories = bucketCategoryCounts[bucket];

      // Prefer candidates whose target is still under the soft global cap; fall back if all are at/above cap.
      const underCap = pool.filter((c) => (globalTargetCounts.get(c.target.id) ?? 0) < softTargetCap);
      const eligible = underCap.length > 0 ? underCap : pool;

      eligible.sort((a, b) => {
        const tierDiff = clusterPriorityTier(b) - clusterPriorityTier(a);
        if (tierDiff !== 0) return tierDiff;

        const btDiff = (bTargets.get(a.target.id) ?? 0) - (bTargets.get(b.target.id) ?? 0);
        if (btDiff !== 0) return btDiff;

        const gtDiff = (globalTargetCounts.get(a.target.id) ?? 0) - (globalTargetCounts.get(b.target.id) ?? 0);
        if (gtDiff !== 0) return gtDiff;

        const bcDiff = (bCategories.get(a.target.category) ?? 0) - (bCategories.get(b.target.category) ?? 0);
        if (bcDiff !== 0) return bcDiff;

        const gcDiff = (globalCategoryCounts.get(a.target.category) ?? 0) - (globalCategoryCounts.get(b.target.category) ?? 0);
        if (gcDiff !== 0) return gcDiff;

        if (Math.abs(b.notSureRate - a.notSureRate) > 1e-9) return b.notSureRate - a.notSureRate;
        if (Math.abs(b.avgTurn - a.avgTurn) > 1e-9) return b.avgTurn - a.avgTurn;

        return seededHash(seed, a.clusterId) - seededHash(seed, b.clusterId) || a.clusterId.localeCompare(b.clusterId);
      });

      const chosen = eligible[0]!;
      const idxInPool = pool.indexOf(chosen);
      pool.splice(idxInPool, 1);

      pickedAi.push({ bucket, cluster: chosen });
      bucketPickedCount[bucket]++;
      bTargets.set(chosen.target.id, (bTargets.get(chosen.target.id) ?? 0) + 1);
      globalTargetCounts.set(chosen.target.id, (globalTargetCounts.get(chosen.target.id) ?? 0) + 1);
      bCategories.set(chosen.target.category, (bCategories.get(chosen.target.category) ?? 0) + 1);
      globalCategoryCounts.set(chosen.target.category, (globalCategoryCounts.get(chosen.target.category) ?? 0) + 1);
      progressed = true;
    }
    if (!progressed) break;
  }

  // Pick bucket 6 (`human_shorthand_invalid`): curated evals snapshots first, then human export by shorthand priority,
  // balancing across targets/categories.
  const humanQuota = quotas.human_shorthand_invalid;
  const remainingHuman = [...opts.humanCandidates];
  const humanTargetCounts = new Map<string, number>();
  const humanCategoryCounts = new Map<string, number>();
  const pickedHuman: AnswererEvalCase[] = [];

  while (pickedHuman.length < humanQuota && remainingHuman.length > 0) {
    remainingHuman.sort((a, b) => {
      if (a.fromSnapshots !== b.fromSnapshots) return a.fromSnapshots ? -1 : 1;
      const htDiff =
        (humanTargetCounts.get(a.evalCase.target.id) ?? 0) - (humanTargetCounts.get(b.evalCase.target.id) ?? 0);
      if (htDiff !== 0) return htDiff;
      const hcDiff =
        (humanCategoryCounts.get(a.evalCase.target.category) ?? 0) -
        (humanCategoryCounts.get(b.evalCase.target.category) ?? 0);
      if (hcDiff !== 0) return hcDiff;
      if (b.priority !== a.priority) return b.priority - a.priority;
      return (
        seededHash(seed, a.dedupeKey) - seededHash(seed, b.dedupeKey) ||
        a.evalCase.id.localeCompare(b.evalCase.id)
      );
    });

    const chosen = remainingHuman.shift()!;
    const cleanCase: AnswererEvalCase = {
      ...chosen.evalCase,
      history: chosen.evalCase.history.map(({ q, a }) => ({ q, a })),
    };
    pickedHuman.push(cleanCase);
    humanTargetCounts.set(cleanCase.target.id, (humanTargetCounts.get(cleanCase.target.id) ?? 0) + 1);
    humanCategoryCounts.set(cleanCase.target.category, (humanCategoryCounts.get(cleanCase.target.category) ?? 0) + 1);
  }

  const aiCases: AnswererEvalCase[] = pickedAi.map(({ bucket, cluster }) => {
    const rep = pickRepresentativeTurn(cluster, bucket);
    return {
      id: cluster.clusterId,
      target: {
        id: cluster.target.id,
        title: cluster.target.title,
        category: cluster.target.category,
      },
      article: cluster.article,
      articleSource: cluster.articleSource,
      bucket,
      // Strictly `{ q, a }` only (prod-parity: never include prior answerer reason or citations).
      history: rep.history.map(({ q, a }) => ({ q, a })),
      question: rep.question,
      source: {
        run: rep.run,
        gameId: rep.gameId,
        turn: rep.turn,
        disagreement: cluster.disagreement,
        notSureRate: Number(cluster.notSureRate.toFixed(4)),
      },
    };
  });

  const bucketOrder = new Map<EvalBucket, number>(ALL_BUCKETS.map((b, i) => [b, i]));
  const cases = [...aiCases, ...pickedHuman].sort((a, b) => {
    const bDiff = bucketOrder.get(a.bucket)! - bucketOrder.get(b.bucket)!;
    if (bDiff !== 0) return bDiff;
    if (a.target.id !== b.target.id) return a.target.id.localeCompare(b.target.id);
    if (a.source.turn !== b.source.turn) return a.source.turn - b.source.turn;
    return a.id.localeCompare(b.id);
  });

  const bucketCounts: Record<EvalBucket, number> = {
    simple_factual: 0,
    nuance_trap: 0,
    absence_negative: 0,
    compound_or: 0,
    context_followup: 0,
    human_shorthand_invalid: 0,
  };
  for (const c of cases) {
    bucketCounts[c.bucket]++;
  }

  return { cases, quotas, bucketCounts };
}
