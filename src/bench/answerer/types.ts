import { join } from "node:path";
import type { ChatRequest, ReasoningEffort } from "../../engine/chat";
import type { Answer } from "../../engine/rules";
import { formatGuesserKey } from "../../engine/scoring";
import type { Category, TargetCategory, Usage } from "../../engine/types";
import { ROOT } from "../config";

export const ANSWERER_EVAL_ROOT = join(ROOT, "private/answerer-eval");

export const DEFAULT_CLUSTER_MODEL = "anthropic/claude-haiku-5.5";
export const DEFAULT_CLUSTER_COUNT = 250;
export const DEFAULT_CLUSTER_CONCURRENCY = 6;
export const DEFAULT_CLUSTER_BUDGET = 5;
export const DEFAULT_JEV_BATCH_SIZE = 20;
export const DEFAULT_SEED = 20;

export const DEFAULT_LABEL_MODELS = [
  "anthropic/claude-opus-5.5",
  "google/gemini-4-neon",
  "openai/gpt-6.2-sol",
] as const;
export const DEFAULT_LABEL_CONCURRENCY = 6;
export const DEFAULT_LABEL_BUDGET = 15;

export const DEFAULT_RUN_CONCURRENCY = 8;
export const DEFAULT_RUN_BUDGET = 15;

export const AI_BUCKETS = [
  "simple_factual",
  "nuance_trap",
  "absence_negative",
  "compound_or",
  "context_followup",
] as const;

export type AiBucket = (typeof AI_BUCKETS)[number];

export const ALL_BUCKETS = [...AI_BUCKETS, "human_shorthand_invalid"] as const;
export type EvalBucket = (typeof ALL_BUCKETS)[number];

export const BUCKET_WEIGHTS: Record<EvalBucket, number> = {
  simple_factual: 0.15,
  nuance_trap: 0.25,
  absence_negative: 0.15,
  compound_or: 0.15,
  context_followup: 0.15,
  human_shorthand_invalid: 0.15,
};

export type DisagreementKind = "none" | "soft" | "hard";
export type ArticleSource = "private" | "evals";

export interface HistoryTurn {
  q: string;
  a: Answer;
}

export interface EvalTargetRef {
  id: string;
  title: string;
  category: TargetCategory;
}

export interface ExtractedTurn {
  run: string;
  gameId: string;
  turn: number;
  question: string;
  answer: Answer;
  history: HistoryTurn[];
  target: EvalTargetRef;
  article: string;
  articleSource: ArticleSource;
}

export interface NormalizedQuestionGroup {
  /** 1-based ID within its target (`1..N`). */
  id: number;
  normalized: string;
  canonical: string;
  answerCounts: Record<Answer, number>;
  turns: ExtractedTurn[];
}

export interface TargetQuestionSet {
  target: EvalTargetRef;
  article: string;
  articleSource: ArticleSource;
  summary: string;
  groups: NormalizedQuestionGroup[];
  /** Deterministic fingerprint of the ordered normalized questions for safe resume. */
  fingerprint: string;
}

export interface CompactTurnRef {
  run: string;
  gameId: string;
  turn: number;
  question: string;
  answer: Answer;
}

export interface SemanticCluster {
  clusterId: string;
  target: EvalTargetRef;
  article: string;
  articleSource: ArticleSource;
  canonical: string;
  questionIds: number[];
  memberQuestions: string[];
  memberCount: number;
  answerCounts: Record<Answer, number>;
  disagreement: DisagreementKind;
  notSureRate: number;
  avgTurn: number;
  bucket?: AiBucket;
  bucketConfidence?: number;
  turns: ExtractedTurn[];
}

export interface InspectableCluster extends Omit<SemanticCluster, "turns"> {
  bucket: AiBucket;
  bucketConfidence: number;
  turns: CompactTurnRef[];
}

export interface AnswererEvalCase {
  id: string;
  target: EvalTargetRef;
  article: string;
  articleSource: ArticleSource;
  bucket: EvalBucket;
  history: HistoryTurn[];
  question: string;
  source: {
    run: string;
    gameId: string;
    turn: number;
    disagreement: DisagreementKind;
    notSureRate: number;
  };
  /** Optional verified gold labels carried over from `evals/snapshots.json`. */
  expect?: Answer[];
}

export interface ClustersFile {
  run: string;
  season: string;
  sources: string[];
  clusterModel: string;
  generatedAt: string;
  stats: {
    gamesRead: number;
    errorGamesSkipped: number;
    turnsExtracted: number;
    targets: number;
    normalizedQuestions: number;
    clusters: number;
    hardDisagreementClusters: number;
    softDisagreementClusters: number;
    bucketCounts: Record<AiBucket, number>;
  };
  cost: {
    cluster: number;
    classify: number;
    total: number;
  };
  clusters: InspectableCluster[];
}

export interface PersistedTargetCluster {
  fingerprint: string;
  clusterModel: string;
  partition: number[][];
}

export interface PersistedClusterBucket {
  canonical: string;
  bucket: AiBucket;
  confidence: number;
}

export interface ClusterRunState {
  run: string;
  season: string;
  sources: string[];
  clusterModel: string;
  cost: {
    cluster: number;
    classify: number;
  };
  targets: Record<string, PersistedTargetCluster>;
  classifications: Record<string, PersistedClusterBucket>;
}

export interface JudgeAnswer {
  model: string;
  answer: Answer;
  reason: string;
  cited: number[];
  citedUnseen: number[];
  commands: number;
  durationMs: number;
  usage: Usage;
}

export interface LabelsFile {
  run: string;
  models: string[];
  updatedAt: string;
  cost: number;
  /** Map of caseId -> (modelId -> JudgeAnswer). */
  cases: Record<string, Record<string, JudgeAnswer>>;
}

export type GoldAdjudication = "unanimous" | "human" | "verified";

export interface GoldCase extends AnswererEvalCase {
  expect: Answer[];
  adjudication: GoldAdjudication;
  /** Recorded judge answers (present for judge-labeled and reviewed cases). */
  judges?: Record<string, Answer>;
  /** Optional reviewer note carried over from `review.json`. */
  note?: string;
}

export interface GoldStats {
  totalCases: number;
  goldCases: number;
  unanimous: number;
  verified: number;
  humanAdjudicated: number;
  pendingReview: number;
  incomplete: number;
}

export interface GoldFile {
  run: string;
  models: string[];
  generatedAt: string;
  stats: GoldStats;
  cases: GoldCase[];
}

export interface ReviewJudgeView {
  answer: Answer;
  reason: string;
  cited: number[];
  citedUnseen: number[];
}

export interface ReviewEntry {
  id: string;
  target: EvalTargetRef;
  article: string;
  articleSource: ArticleSource;
  bucket: EvalBucket;
  history: HistoryTurn[];
  question: string;
  source: AnswererEvalCase["source"];
  judges: Record<string, ReviewJudgeView>;
  /**
   * Fill in one or more acceptable answers (e.g. ["yes"] or ["yes", "not_sure"])
   * to adjudicate this split. Leave empty ([]) to exclude it from gold.json.
   */
  expect: Answer[];
  /** Optional note explaining the adjudication. */
  note?: string;
}

export interface ReviewFile {
  run: string;
  models: string[];
  generatedAt: string;
  instructions: string;
  entries: ReviewEntry[];
}

export interface CandidateCaseResult {
  caseId: string;
  answer: Answer;
  reason: string;
  cited: number[];
  citedUnseen: number[];
  commands: number;
  durationMs: number;
  usage: Usage;
}

export type AnswererTier = NonNullable<ChatRequest["tier"]>;

export interface CandidateResultFile {
  run: string;
  model: string;
  effort?: ReasoningEffort;
  tier?: AnswererTier;
  modelSlug: string;
  updatedAt: string;
  cost: number;
  /** Map of caseId -> CandidateCaseResult. */
  results: Record<string, CandidateCaseResult>;
}

export function isAiBucket(v: string): v is AiBucket {
  return (AI_BUCKETS as readonly string[]).includes(v);
}

export function slugify(s: string): string {
  const slug = s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "item";
}

/**
 * Filesystem-safe slug for candidate answerer configs (preserves dots so e.g. 5.5
 * stays readable and distinct, and joins optional effort / tier with `--` so they
 * never collide with bare-model slugs).
 */
export function modelSlug(model: string, effort?: ReasoningEffort, tier?: AnswererTier): string {
  const base = model
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const parts = [base || "model"];
  if (effort) parts.push(effort);
  if (tier) parts.push(tier);
  return parts.join("--");
}

/** Display label for a candidate answerer config (bare model, `model@effort`, with optional `[tier]`). */
export function formatCandidateLabel(model: string, effort?: ReasoningEffort, tier?: AnswererTier): string {
  const base = formatGuesserKey(model, effort);
  return tier ? `${base} [${tier}]` : base;
}

export function validateAnswererTier(raw: string | undefined): AnswererTier | undefined {
  if (raw === undefined) return undefined;
  if (raw === "standard") return "standard";
  throw new Error(`invalid --tier "${raw}" (expected "standard")`);
}

export function validateRunName(run: string): string {
  const trimmed = run.trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
    throw new Error(`invalid --run name "${run}" (must be a plain directory name)`);
  }
  return trimmed;
}

export function answererEvalPaths(rootDir = ANSWERER_EVAL_ROOT) {
  return {
    rootDir,
    runDir: (run: string) => join(rootDir, validateRunName(run)),
    clusterState: (run: string) => join(rootDir, validateRunName(run), "cluster-state.json"),
    clusters: (run: string) => join(rootDir, validateRunName(run), "clusters.json"),
    cases: (run: string) => join(rootDir, validateRunName(run), "cases.json"),
    labels: (run: string) => join(rootDir, validateRunName(run), "labels.json"),
    gold: (run: string) => join(rootDir, validateRunName(run), "gold.json"),
    review: (run: string) => join(rootDir, validateRunName(run), "review.json"),
    resultsDir: (run: string) => join(rootDir, validateRunName(run), "results"),
    resultFile: (run: string, modelSlug: string) => join(rootDir, validateRunName(run), "results", `${modelSlug}.json`),
  };
}
