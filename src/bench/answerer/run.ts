import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ChatClient, ReasoningEffort } from "../../engine/chat";
import type { Provider } from "../../engine/models";
import { formatGuesserKey, parseGuesserSpec } from "../../engine/scoring";
import { writeJson } from "../store";
import { AnswererBudgetExceededError, AnswererBudgetTracker, mapLimitSettled } from "./budget";
import { evaluateAnswererCase, loadCaseArticle } from "./eval";
import { loadGold, loadReview, mergeReviewIntoGold } from "./label";
import {
  ANSWERER_EVAL_ROOT,
  type AnswererTier,
  type CandidateCaseResult,
  type CandidateResultFile,
  type GoldCase,
  type GoldFile,
  answererEvalPaths,
  formatCandidateLabel,
  modelSlug,
  validateAnswererTier,
} from "./types";

export function loadCandidateResult(
  run: string,
  modelSpec: string,
  rootDir = ANSWERER_EVAL_ROOT,
  tier?: AnswererTier,
): CandidateResultFile | null {
  const { model, effort } = parseGuesserSpec(modelSpec);
  const slug = modelSlug(model, effort, tier);
  const file = answererEvalPaths(rootDir).resultFile(run, slug);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as CandidateResultFile;
}

export function loadAllCandidateResults(run: string, rootDir = ANSWERER_EVAL_ROOT): CandidateResultFile[] {
  const dir = answererEvalPaths(rootDir).resultsDir(run);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  return files.map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as CandidateResultFile);
}

/**
 * Loads `gold.json` and automatically merges any adjudicated entries from `review.json`
 * (if present), persisting updated `gold.json` when changes occur.
 */
export function loadAndSyncGold(
  run: string,
  opts: { rootDir?: string; log?: (msg: string) => void } = {},
): { gold: GoldFile; reviewMerged: { added: number; updated: number; removed: number } } {
  const rootDir = opts.rootDir ?? ANSWERER_EVAL_ROOT;
  const p = answererEvalPaths(rootDir);
  let gold = loadGold(run, rootDir);
  const review = loadReview(run, rootDir);

  if (!review) {
    return { gold, reviewMerged: { added: 0, updated: 0, removed: 0 } };
  }

  const merged = mergeReviewIntoGold(gold, review);
  if (merged.changed) {
    gold = merged.gold;
    writeJson(p.gold(run), gold);
    if (merged.added > 0 || merged.updated > 0 || merged.removed > 0) {
      opts.log?.(
        `synced review.json into gold.json (+${merged.added} added, ${merged.updated} updated, ${merged.removed} removed; ${merged.pendingReview} pending review)`,
      );
    }
  }

  return {
    gold,
    reviewMerged: { added: merged.added, updated: merged.updated, removed: merged.removed },
  };
}

export interface AnswererRunArgs {
  command: "run";
  run: string;
  models: string[];
  tier?: AnswererTier;
  budget: number;
  concurrency: number;
  route?: string;
}

export interface AnswererRunDeps {
  createBenchChat: (opts: {
    models: string[];
    route?: string;
    env?: Record<string, string | undefined>;
    factories?: Partial<Record<Provider, (apiKey: string) => ChatClient>>;
  }) => { chat: ChatClient; summary: string };
  env?: Record<string, string | undefined>;
  factories?: Partial<Record<Provider, (apiKey: string) => ChatClient>>;
  chat?: ChatClient;
  rootDir?: string;
  privateArticlesDir?: string;
  evalsArticlesDir?: string;
  log?: (msg: string) => void;
}

export interface ModelRunSummary {
  model: string;
  effort?: ReasoningEffort;
  tier?: AnswererTier;
  label: string;
  modelSlug: string;
  completed: number;
  totalGold: number;
  newlyEvaluated: number;
  skipped: number;
  cost: number;
  resultPath: string;
}

export interface AnswererRunOutcome {
  run: string;
  models: string[];
  tier?: AnswererTier;
  stoppedForBudget: boolean;
  spent: number;
  totalGoldCases: number;
  pendingReviewSkipped: number;
  reviewMerged: { added: number; updated: number; removed: number };
  results: ModelRunSummary[];
  goldPath: string;
}

function sumResultCost(results: Record<string, CandidateCaseResult>): number {
  let total = 0;
  for (const r of Object.values(results)) {
    if (Number.isFinite(r.usage?.cost)) {
      total += r.usage.cost;
    }
  }
  return total;
}

function loadOrInitCandidateFile(
  filePath: string,
  run: string,
  model: string,
  slug: string,
  effort?: ReasoningEffort,
  tier?: AnswererTier,
): CandidateResultFile {
  if (existsSync(filePath)) {
    const prev = JSON.parse(readFileSync(filePath, "utf8")) as Partial<CandidateResultFile>;
    const prevLabel = prev.model ? formatCandidateLabel(prev.model, prev.effort, prev.tier) : undefined;
    const nextLabel = formatCandidateLabel(model, effort, tier);
    if (prevLabel && prevLabel !== nextLabel) {
      throw new Error(
        `result file slug collision at ${filePath}: existing file is for "${prevLabel}", cannot overwrite with "${nextLabel}"`,
      );
    }
    const results = prev.results ?? {};
    return {
      run,
      model,
      ...(effort !== undefined ? { effort } : {}),
      ...(tier !== undefined ? { tier } : {}),
      modelSlug: slug,
      updatedAt: prev.updatedAt ?? new Date().toISOString(),
      cost: prev.cost ?? sumResultCost(results),
      results,
    };
  }
  return {
    run,
    model,
    ...(effort !== undefined ? { effort } : {}),
    ...(tier !== undefined ? { tier } : {}),
    modelSlug: slug,
    updatedAt: new Date().toISOString(),
    cost: 0,
    results: {},
  };
}

interface ResolvedCandidate {
  model: string;
  effort?: ReasoningEffort;
  tier?: AnswererTier;
  spec: string;
  label: string;
  slug: string;
}

export async function runAnswererEval(
  args: AnswererRunArgs,
  deps: AnswererRunDeps,
): Promise<AnswererRunOutcome> {
  const log = deps.log ?? console.log;
  const envMap = deps.env ?? process.env;
  const rootDir = deps.rootDir ?? ANSWERER_EVAL_ROOT;
  const p = answererEvalPaths(rootDir);
  const goldPath = p.gold(args.run);
  const tier = validateAnswererTier(args.tier);

  // Parse, validate, and deduplicate candidate specs and guard against slug collisions upfront.
  const candidates: ResolvedCandidate[] = [];
  const seenSpecs = new Set<string>();
  const slugOwner = new Map<string, string>();
  for (const raw of args.models) {
    const parsed = parseGuesserSpec(raw);
    const spec = formatGuesserKey(parsed.model, parsed.effort);
    if (seenSpecs.has(spec)) continue;
    const label = formatCandidateLabel(parsed.model, parsed.effort, tier);
    const slug = modelSlug(parsed.model, parsed.effort, tier);
    const owner = slugOwner.get(slug);
    if (owner && owner !== label) {
      throw new Error(`candidate models "${owner}" and "${label}" collide on result slug "${slug}"`);
    }
    seenSpecs.add(spec);
    slugOwner.set(slug, label);
    candidates.push({
      model: parsed.model,
      ...(parsed.effort !== undefined ? { effort: parsed.effort } : {}),
      ...(tier !== undefined ? { tier } : {}),
      spec,
      label,
      slug,
    });
  }

  // Load gold.json and sync any human-adjudicated splits from review.json.
  const { gold, reviewMerged } = loadAndSyncGold(args.run, { rootDir, log });
  // Only evaluate resolved gold cases (non-empty expect).
  const goldCases: GoldCase[] = gold.cases.filter((c) => Array.isArray(c.expect) && c.expect.length > 0);
  const pendingReviewSkipped = gold.stats?.pendingReview ?? 0;

  // Load or initialize per-candidate result files.
  const filesBySlug = new Map<string, { file: CandidateResultFile; path: string; newlyEvaluated: number; skipped: number }>();
  interface CandidateJob {
    candidate: ResolvedCandidate;
    goldCase: GoldCase;
  }
  const pendingJobs: CandidateJob[] = [];

  for (const candidate of candidates) {
    const resultPath = p.resultFile(args.run, candidate.slug);
    const file = loadOrInitCandidateFile(resultPath, args.run, candidate.model, candidate.slug, candidate.effort, candidate.tier);
    let skipped = 0;
    for (const goldCase of goldCases) {
      if (file.results[goldCase.id]) {
        skipped++;
      } else {
        pendingJobs.push({ candidate, goldCase });
      }
    }
    filesBySlug.set(candidate.slug, { file, path: resultPath, newlyEvaluated: 0, skipped });
  }

  const budget = new AnswererBudgetTracker(args.budget);

  // Preload articles for pending cases so missing files fail fast before spending money.
  const articleCache = new Map<string, string>();
  for (const job of pendingJobs) {
    loadCaseArticle(job.goldCase, {
      privateArticlesDir: deps.privateArticlesDir,
      evalsArticlesDir: deps.evalsArticlesDir,
      cache: articleCache,
    });
  }

  let baseChat: ChatClient | undefined = deps.chat;
  if (!baseChat && pendingJobs.length > 0) {
    const neededModels = [...new Set(pendingJobs.map((j) => j.candidate.model))];
    const created = deps.createBenchChat({
      models: neededModels,
      route: args.route,
      env: envMap,
      factories: deps.factories,
    });
    baseChat = created.chat;
    log(`routes: ${created.summary}`);
  }

  const totalSkipped = [...filesBySlug.values()].reduce((s, e) => s + e.skipped, 0);
  log(
    `evaluating ${candidates.length} model(s)${tier ? ` (tier: ${tier})` : ""} across ${goldCases.length} gold cases (${pendingJobs.length} pending, ${totalSkipped} cached${pendingReviewSkipped > 0 ? `, ${pendingReviewSkipped} unadjudicated splits skipped` : ""}); budget $${args.budget.toFixed(2)}`,
  );

  let stoppedForBudget = false;
  const persistCandidateFile = (slug: string) => {
    const entry = filesBySlug.get(slug)!;
    entry.file.cost = sumResultCost(entry.file.results);
    entry.file.updatedAt = new Date().toISOString();
    writeJson(entry.path, entry.file);
  };

  if (pendingJobs.length > 0) {
    const runChat = budget.chatFor("run", baseChat!);
    try {
      await mapLimitSettled(pendingJobs, args.concurrency, async (job) => {
        const article = loadCaseArticle(job.goldCase, {
          privateArticlesDir: deps.privateArticlesDir,
          evalsArticlesDir: deps.evalsArticlesDir,
          cache: articleCache,
        });
        const evaluated = await evaluateAnswererCase({
          chat: runChat,
          model: job.candidate.model,
          effort: job.candidate.effort,
          tier: job.candidate.tier,
          evalCase: job.goldCase,
          article,
        });
        const entry = filesBySlug.get(job.candidate.slug)!;
        entry.file.results[job.goldCase.id] = {
          caseId: job.goldCase.id,
          ...evaluated,
        };
        entry.newlyEvaluated++;
        persistCandidateFile(job.candidate.slug);
      });
    } catch (err) {
      for (const candidate of candidates) {
        const entry = filesBySlug.get(candidate.slug)!;
        if (entry.newlyEvaluated > 0) persistCandidateFile(candidate.slug);
      }
      if (err instanceof AnswererBudgetExceededError) {
        stoppedForBudget = true;
      } else {
        throw err;
      }
    }
  }

  const summaries: ModelRunSummary[] = candidates.map((candidate) => {
    const entry = filesBySlug.get(candidate.slug)!;
    const completed = goldCases.filter((gc) => entry.file.results[gc.id] !== undefined).length;
    return {
      model: candidate.model,
      ...(candidate.effort !== undefined ? { effort: candidate.effort } : {}),
      ...(candidate.tier !== undefined ? { tier: candidate.tier } : {}),
      label: candidate.label,
      modelSlug: entry.file.modelSlug,
      completed,
      totalGold: goldCases.length,
      newlyEvaluated: entry.newlyEvaluated,
      skipped: entry.skipped,
      cost: entry.file.cost,
      resultPath: entry.path,
    };
  });

  if (stoppedForBudget) {
    const progress = summaries.map((s) => `${s.label}=${s.completed}/${s.totalGold}`).join(", ");
    log(
      `stopped for budget during evaluation ($${budget.totalSpent().toFixed(4)} / $${args.budget.toFixed(2)}); ${progress}`,
    );
  } else {
    for (const s of summaries) {
      log(
        `  ${s.label}: ${s.completed}/${s.totalGold} cases (${s.newlyEvaluated} new, ${s.skipped} cached), total $${s.cost.toFixed(4)} -> ${s.resultPath}`,
      );
    }
    log(`spent $${budget.totalSpent().toFixed(4)} in this run`);
  }

  return {
    run: args.run,
    models: candidates.map((c) => c.spec),
    ...(tier !== undefined ? { tier } : {}),
    stoppedForBudget,
    spent: budget.totalSpent(),
    totalGoldCases: goldCases.length,
    pendingReviewSkipped,
    reviewMerged,
    results: summaries,
    goldPath,
  };
}
