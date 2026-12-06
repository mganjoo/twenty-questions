import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ChatClient } from "../../engine/chat";
import type { Provider } from "../../engine/models";
import { writeJson } from "../store";
import { AnswererBudgetExceededError, AnswererBudgetTracker, mapLimitSettled } from "./budget";
import { evaluateAnswererCase, loadCaseArticle } from "./eval";
import { loadGold, loadReview, mergeReviewIntoGold } from "./label";
import {
  ANSWERER_EVAL_ROOT,
  type CandidateCaseResult,
  type CandidateResultFile,
  type GoldCase,
  type GoldFile,
  answererEvalPaths,
  modelSlug,
} from "./types";

export function loadCandidateResult(
  run: string,
  model: string,
  rootDir = ANSWERER_EVAL_ROOT,
): CandidateResultFile | null {
  const slug = modelSlug(model);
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
): CandidateResultFile {
  if (existsSync(filePath)) {
    const prev = JSON.parse(readFileSync(filePath, "utf8")) as Partial<CandidateResultFile>;
    if (prev.model && prev.model !== model) {
      throw new Error(
        `result file slug collision at ${filePath}: existing file is for "${prev.model}", cannot overwrite with "${model}"`,
      );
    }
    const results = prev.results ?? {};
    return {
      run,
      model,
      modelSlug: slug,
      updatedAt: prev.updatedAt ?? new Date().toISOString(),
      cost: prev.cost ?? sumResultCost(results),
      results,
    };
  }
  return {
    run,
    model,
    modelSlug: slug,
    updatedAt: new Date().toISOString(),
    cost: 0,
    results: {},
  };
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

  // Deduplicate models and guard against slug collisions upfront.
  const models: string[] = [];
  const slugOwner = new Map<string, string>();
  for (const m of args.models) {
    if (models.includes(m)) continue;
    const slug = modelSlug(m);
    const owner = slugOwner.get(slug);
    if (owner && owner !== m) {
      throw new Error(`candidate models "${owner}" and "${m}" collide on result slug "${slug}"`);
    }
    slugOwner.set(slug, m);
    models.push(m);
  }

  // Load gold.json and sync any human-adjudicated splits from review.json.
  const { gold, reviewMerged } = loadAndSyncGold(args.run, { rootDir, log });
  // Only evaluate resolved gold cases (non-empty expect).
  const goldCases: GoldCase[] = gold.cases.filter((c) => Array.isArray(c.expect) && c.expect.length > 0);
  const pendingReviewSkipped = gold.stats?.pendingReview ?? 0;

  // Load or initialize per-candidate result files.
  const filesByModel = new Map<string, { file: CandidateResultFile; path: string; newlyEvaluated: number; skipped: number }>();
  interface CandidateJob {
    model: string;
    goldCase: GoldCase;
  }
  const pendingJobs: CandidateJob[] = [];

  for (const model of models) {
    const slug = modelSlug(model);
    const resultPath = p.resultFile(args.run, slug);
    const file = loadOrInitCandidateFile(resultPath, args.run, model, slug);
    let skipped = 0;
    for (const goldCase of goldCases) {
      if (file.results[goldCase.id]) {
        skipped++;
      } else {
        pendingJobs.push({ model, goldCase });
      }
    }
    filesByModel.set(model, { file, path: resultPath, newlyEvaluated: 0, skipped });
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
    const neededModels = [...new Set(pendingJobs.map((j) => j.model))];
    const created = deps.createBenchChat({
      models: neededModels,
      route: args.route,
      env: envMap,
      factories: deps.factories,
    });
    baseChat = created.chat;
    log(`routes: ${created.summary}`);
  }

  const totalSkipped = [...filesByModel.values()].reduce((s, e) => s + e.skipped, 0);
  log(
    `evaluating ${models.length} model(s) across ${goldCases.length} gold cases (${pendingJobs.length} pending, ${totalSkipped} cached${pendingReviewSkipped > 0 ? `, ${pendingReviewSkipped} unadjudicated splits skipped` : ""}); budget $${args.budget.toFixed(2)}`,
  );

  let stoppedForBudget = false;
  const persistModelFile = (model: string) => {
    const entry = filesByModel.get(model)!;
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
          model: job.model,
          evalCase: job.goldCase,
          article,
        });
        const entry = filesByModel.get(job.model)!;
        entry.file.results[job.goldCase.id] = {
          caseId: job.goldCase.id,
          ...evaluated,
        };
        entry.newlyEvaluated++;
        persistModelFile(job.model);
      });
    } catch (err) {
      for (const model of models) {
        const entry = filesByModel.get(model)!;
        if (entry.newlyEvaluated > 0) persistModelFile(model);
      }
      if (err instanceof AnswererBudgetExceededError) {
        stoppedForBudget = true;
      } else {
        throw err;
      }
    }
  }

  const summaries: ModelRunSummary[] = models.map((model) => {
    const entry = filesByModel.get(model)!;
    const completed = goldCases.filter((gc) => entry.file.results[gc.id] !== undefined).length;
    return {
      model,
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
    const progress = summaries.map((s) => `${s.model}=${s.completed}/${s.totalGold}`).join(", ");
    log(
      `stopped for budget during evaluation ($${budget.totalSpent().toFixed(4)} / $${args.budget.toFixed(2)}); ${progress}`,
    );
  } else {
    for (const s of summaries) {
      log(
        `  ${s.model}: ${s.completed}/${s.totalGold} cases (${s.newlyEvaluated} new, ${s.skipped} cached), total $${s.cost.toFixed(4)} -> ${s.resultPath}`,
      );
    }
    log(`spent $${budget.totalSpent().toFixed(4)} in this run`);
  }

  return {
    run: args.run,
    models,
    stoppedForBudget,
    spent: budget.totalSpent(),
    totalGoldCases: goldCases.length,
    pendingReviewSkipped,
    reviewMerged,
    results: summaries,
    goldPath,
  };
}
