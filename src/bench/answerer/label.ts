import { existsSync, readFileSync } from "node:fs";
import type { ChatClient } from "../../engine/chat";
import type { Provider } from "../../engine/models";
import { ANSWERS, type Answer } from "../../engine/rules";
import { writeJson } from "../store";
import { AnswererBudgetExceededError, AnswererBudgetTracker, mapLimitSettled } from "./budget";
import { evaluateAnswererCase, loadCaseArticle, loadCases } from "./eval";
import {
  ANSWERER_EVAL_ROOT,
  type AnswererEvalCase,
  type GoldCase,
  type GoldFile,
  type GoldStats,
  type JudgeAnswer,
  type LabelsFile,
  type ReviewEntry,
  type ReviewFile,
  type ReviewJudgeView,
  answererEvalPaths,
} from "./types";

const VALID_ANSWERS = new Set<string>(ANSWERS);

export const REVIEW_INSTRUCTIONS =
  'Inspect each split and fill "expect" with one or more acceptable answers ("yes", "no", "not_sure", "invalid_question"), e.g. ["yes"] or ["yes", "not_sure"]. Leave "expect": [] to exclude a case from gold.json. Apply edits with "pnpm bench answerer label --run <run> --apply-review" or automatically when running "pnpm bench answerer run".';

export function validateExpectList(raw: unknown, caseId: string): Answer[] {
  if (!Array.isArray(raw)) {
    throw new Error(`invalid expect for case "${caseId}": expected an array of answers`);
  }
  const seen = new Set<Answer>();
  const out: Answer[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !VALID_ANSWERS.has(item)) {
      throw new Error(
        `invalid expect value ${JSON.stringify(item)} for case "${caseId}" (expected one of ${ANSWERS.join(", ")})`,
      );
    }
    const ans = item as Answer;
    if (!seen.has(ans)) {
      seen.add(ans);
      out.push(ans);
    }
  }
  return out;
}

function sameAnswerArray(a: readonly Answer[], b: readonly Answer[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function computeGoldStats(
  cases: readonly GoldCase[],
  opts: { totalCases: number; pendingReview: number; incomplete: number },
): GoldStats {
  let unanimous = 0;
  let verified = 0;
  let humanAdjudicated = 0;
  for (const c of cases) {
    if (c.adjudication === "unanimous") unanimous++;
    else if (c.adjudication === "verified") verified++;
    else if (c.adjudication === "human") humanAdjudicated++;
  }
  return {
    totalCases: opts.totalCases,
    goldCases: cases.length,
    unanimous,
    verified,
    humanAdjudicated,
    pendingReview: opts.pendingReview,
    incomplete: opts.incomplete,
  };
}

export function parseReviewFile(raw: unknown, fallbackRun = ""): ReviewFile {
  const isBareArray = Array.isArray(raw);
  if (!isBareArray && (typeof raw !== "object" || raw === null)) {
    throw new Error("invalid review.json: expected an object with an entries array");
  }
  const obj = isBareArray ? null : (raw as Record<string, unknown>);
  const rawEntries = isBareArray ? raw : obj?.entries;
  if (!Array.isArray(rawEntries)) {
    throw new Error("invalid review.json: missing entries array");
  }

  const entries: ReviewEntry[] = rawEntries.map((item, idx) => {
    if (typeof item !== "object" || item === null) {
      throw new Error(`invalid review.json: entries[${idx}] must be an object`);
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id.trim()) {
      throw new Error(`invalid review.json: entries[${idx}].id must be a non-empty string`);
    }
    const expect = validateExpectList(rec.expect ?? [], rec.id);
    if (rec.note !== undefined && typeof rec.note !== "string") {
      throw new Error(`invalid review.json: entries[${idx}].note must be a string`);
    }
    return {
      ...(rec as unknown as ReviewEntry),
      expect,
      ...(rec.note !== undefined ? { note: rec.note } : {}),
    };
  });

  return {
    run: typeof obj?.run === "string" ? obj.run : fallbackRun,
    models: Array.isArray(obj?.models) ? (obj.models as string[]) : [],
    generatedAt: typeof obj?.generatedAt === "string" ? obj.generatedAt : new Date().toISOString(),
    instructions: typeof obj?.instructions === "string" ? obj.instructions : REVIEW_INSTRUCTIONS,
    entries,
  };
}

export function loadLabels(run: string, rootDir = ANSWERER_EVAL_ROOT): LabelsFile | null {
  const file = answererEvalPaths(rootDir).labels(run);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as LabelsFile;
}

export function loadReview(run: string, rootDir = ANSWERER_EVAL_ROOT): ReviewFile | null {
  const file = answererEvalPaths(rootDir).review(run);
  if (!existsSync(file)) return null;
  return parseReviewFile(JSON.parse(readFileSync(file, "utf8")) as unknown, run);
}

export function loadGold(run: string, rootDir = ANSWERER_EVAL_ROOT): GoldFile {
  const file = answererEvalPaths(rootDir).gold(run);
  if (!existsSync(file)) {
    throw new Error(`no gold.json for run "${run}" at ${file} — run "bench answerer label --run ${run}" first`);
  }
  const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (Array.isArray(raw)) {
    const cases = raw.map((c) => {
      const gc = c as GoldCase;
      return { ...gc, expect: validateExpectList(gc.expect, gc.id) };
    });
    return {
      run,
      models: [],
      generatedAt: new Date().toISOString(),
      stats: computeGoldStats(cases, { totalCases: cases.length, pendingReview: 0, incomplete: 0 }),
      cases,
    };
  }
  const parsed = raw as GoldFile;
  if (!parsed || !Array.isArray(parsed.cases)) {
    throw new Error(`invalid gold.json at ${file}: expected an object with a cases array`);
  }
  const cases = parsed.cases.map((gc) => ({
    ...gc,
    expect: validateExpectList(gc.expect, gc.id),
  }));
  return {
    ...parsed,
    cases,
  };
}

function baseEvalCaseFields(c: AnswererEvalCase): Omit<AnswererEvalCase, "expect"> {
  return {
    id: c.id,
    target: c.target,
    article: c.article,
    articleSource: c.articleSource,
    bucket: c.bucket,
    history: c.history.map(({ q, a }) => ({ q, a })),
    question: c.question,
    source: c.source,
  };
}

/**
 * Pure consensus/split/merge builder:
 * - Preserves pre-verified `evalCase.expect` (e.g. from `evals/snapshots.json`) directly as `adjudication: "verified"`.
 * - Auto-accepts cases where all `models` agree into `gold.json` with `expect: [answer]`, `adjudication: "unanimous"`.
 * - Emits split cases (where `models` disagree) into `review.json` with every judge's `answer`, `reason`, `cited`, and `citedUnseen`.
 * - Preserves existing human adjudications (`expect` + `note`) from `existingReview` and includes adjudicated splits in `gold.json` as `adjudication: "human"`.
 * - Excludes incomplete cases (missing one or more judge calls) from both `gold.json` and `review.json`.
 */
export function buildGoldAndReview(opts: {
  run: string;
  models: readonly string[];
  cases: readonly AnswererEvalCase[];
  labels: LabelsFile;
  existingReview?: ReviewFile | null;
  generatedAt?: string;
}): { gold: GoldFile; review: ReviewFile } {
  const generatedAt = opts.generatedAt ?? new Date().toISOString();
  const existingById = new Map<string, ReviewEntry>();
  if (opts.existingReview) {
    for (const entry of opts.existingReview.entries) {
      existingById.set(entry.id, {
        ...entry,
        expect: validateExpectList(entry.expect, entry.id),
      });
    }
  }

  const goldCases: GoldCase[] = [];
  const reviewEntries: ReviewEntry[] = [];
  let pendingReview = 0;
  let incomplete = 0;

  for (const evalCase of opts.cases) {
    const base = baseEvalCaseFields(evalCase);
    const existing = existingById.get(evalCase.id);
    const humanExpect = existing?.expect ?? [];
    const humanNote = existing?.note;

    const verifiedExpect =
      Array.isArray(evalCase.expect) && evalCase.expect.length > 0
        ? validateExpectList(evalCase.expect, evalCase.id)
        : [];

    if (verifiedExpect.length > 0) {
      if (humanExpect.length > 0) {
        goldCases.push({
          ...base,
          expect: [...humanExpect],
          adjudication: "human",
          ...(humanNote !== undefined ? { note: humanNote } : {}),
        });
        if (existing) reviewEntries.push(existing);
      } else {
        goldCases.push({
          ...base,
          expect: verifiedExpect,
          adjudication: "verified",
        });
      }
      continue;
    }

    const caseLabels = opts.labels.cases[evalCase.id];
    const allJudgesDone = opts.models.length > 0 && opts.models.every((m) => caseLabels?.[m] !== undefined);

    if (!allJudgesDone) {
      if (humanExpect.length > 0 && existing) {
        const judges: Record<string, Answer> = {};
        for (const [m, view] of Object.entries(existing.judges ?? {})) {
          judges[m] = view.answer;
        }
        goldCases.push({
          ...base,
          expect: [...humanExpect],
          adjudication: "human",
          ...(Object.keys(judges).length > 0 ? { judges } : {}),
          ...(humanNote !== undefined ? { note: humanNote } : {}),
        });
        reviewEntries.push(existing);
      } else {
        incomplete++;
      }
      continue;
    }

    const judgesSummary: Record<string, Answer> = {};
    const reviewJudges: Record<string, ReviewJudgeView> = {};
    const uniqueAnswers = new Set<Answer>();

    for (const model of opts.models) {
      const ja = caseLabels![model]!;
      judgesSummary[model] = ja.answer;
      reviewJudges[model] = {
        answer: ja.answer,
        reason: ja.reason,
        cited: [...ja.cited],
        citedUnseen: [...ja.citedUnseen],
      };
      uniqueAnswers.add(ja.answer);
    }

    if (uniqueAnswers.size === 1) {
      const consensus = caseLabels![opts.models[0]!]!.answer;
      if (humanExpect.length > 0) {
        goldCases.push({
          ...base,
          expect: [...humanExpect],
          adjudication: "human",
          judges: judgesSummary,
          ...(humanNote !== undefined ? { note: humanNote } : {}),
        });
        reviewEntries.push({
          ...base,
          judges: reviewJudges,
          expect: [...humanExpect],
          ...(humanNote !== undefined ? { note: humanNote } : {}),
        });
      } else {
        goldCases.push({
          ...base,
          expect: [consensus],
          adjudication: "unanimous",
          judges: judgesSummary,
        });
      }
      continue;
    }

    // Split: judges disagree.
    const reviewEntry: ReviewEntry = {
      ...base,
      judges: reviewJudges,
      expect: [...humanExpect],
      ...(humanNote !== undefined ? { note: humanNote } : {}),
    };
    reviewEntries.push(reviewEntry);

    if (humanExpect.length > 0) {
      goldCases.push({
        ...base,
        expect: [...humanExpect],
        adjudication: "human",
        judges: judgesSummary,
        ...(humanNote !== undefined ? { note: humanNote } : {}),
      });
    } else {
      pendingReview++;
    }
  }

  const gold: GoldFile = {
    run: opts.run,
    models: [...opts.models],
    generatedAt,
    stats: computeGoldStats(goldCases, {
      totalCases: opts.cases.length,
      pendingReview,
      incomplete,
    }),
    cases: goldCases,
  };

  const review: ReviewFile = {
    run: opts.run,
    models: [...opts.models],
    generatedAt,
    instructions: REVIEW_INSTRUCTIONS,
    entries: reviewEntries,
  };

  return { gold, review };
}

export interface ReviewMergeResult {
  gold: GoldFile;
  added: number;
  updated: number;
  removed: number;
  pendingReview: number;
  changed: boolean;
}

/**
 * Pure merge of human-edited `review.json` entries into an existing `gold.json`.
 * - Entries with non-empty `expect` are added/updated in `gold.cases` as `adjudication: "human"`.
 * - Entries with empty `expect: []` remove any prior `"human"` entry for that case ID.
 */
export function mergeReviewIntoGold(
  gold: GoldFile,
  review: ReviewFile,
  generatedAt = new Date().toISOString(),
): ReviewMergeResult {
  const byId = new Map<string, GoldCase>();
  const order: string[] = [];
  for (const gc of gold.cases) {
    byId.set(gc.id, gc);
    order.push(gc.id);
  }

  let added = 0;
  let updated = 0;
  let removed = 0;
  let pendingReview = 0;

  for (const entry of review.entries) {
    const expect = validateExpectList(entry.expect, entry.id);
    const prev = byId.get(entry.id);

    if (expect.length === 0) {
      pendingReview++;
      if (prev && prev.adjudication === "human") {
        byId.delete(entry.id);
        removed++;
      }
      continue;
    }

    const judges: Record<string, Answer> = {};
    for (const [m, view] of Object.entries(entry.judges ?? {})) {
      judges[m] = view.answer;
    }
    const nextCase: GoldCase = {
      id: entry.id,
      target: entry.target,
      article: entry.article,
      articleSource: entry.articleSource,
      bucket: entry.bucket,
      history: entry.history.map(({ q, a }) => ({ q, a })),
      question: entry.question,
      source: entry.source,
      expect,
      adjudication: "human",
      ...(Object.keys(judges).length > 0 ? { judges } : {}),
      ...(entry.note !== undefined ? { note: entry.note } : {}),
    };

    if (!prev) {
      byId.set(entry.id, nextCase);
      order.push(entry.id);
      added++;
    } else if (
      prev.adjudication !== "human" ||
      !sameAnswerArray(prev.expect, nextCase.expect) ||
      prev.note !== nextCase.note
    ) {
      byId.set(entry.id, nextCase);
      updated++;
    }
  }

  const changed = added > 0 || updated > 0 || removed > 0;
  const mergedCases = order.map((id) => byId.get(id)).filter((c): c is GoldCase => c !== undefined);
  const incomplete = gold.stats?.incomplete ?? 0;
  const totalCases = Math.max(gold.stats?.totalCases ?? 0, mergedCases.length + pendingReview + incomplete);
  const stats = computeGoldStats(mergedCases, { totalCases, pendingReview, incomplete });

  const statsChanged =
    !gold.stats ||
    gold.stats.goldCases !== stats.goldCases ||
    gold.stats.pendingReview !== stats.pendingReview ||
    gold.stats.humanAdjudicated !== stats.humanAdjudicated;

  return {
    gold: {
      ...gold,
      generatedAt: changed || statsChanged ? generatedAt : gold.generatedAt,
      stats,
      cases: mergedCases,
    },
    added,
    updated,
    removed,
    pendingReview,
    changed: changed || statsChanged,
  };
}

export interface AnswererLabelArgs {
  command: "label";
  run: string;
  models: string[];
  budget: number;
  concurrency: number;
  route?: string;
  applyReview: boolean;
}

export interface AnswererLabelDeps {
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

export interface AnswererLabelOutcome {
  run: string;
  models: string[];
  stoppedForBudget: boolean;
  spent: number;
  totalCost: number;
  judgeCallsMade: number;
  judgeCallsSkipped: number;
  stats: GoldStats;
  labelsPath: string;
  goldPath: string;
  reviewPath: string;
}

function loadOrInitLabels(labelsPath: string, run: string, models: string[]): LabelsFile {
  if (existsSync(labelsPath)) {
    const prev = JSON.parse(readFileSync(labelsPath, "utf8")) as Partial<LabelsFile>;
    return {
      run,
      models: [...models],
      updatedAt: prev.updatedAt ?? new Date().toISOString(),
      cost: prev.cost ?? 0,
      cases: prev.cases ?? {},
    };
  }
  return {
    run,
    models: [...models],
    updatedAt: new Date().toISOString(),
    cost: 0,
    cases: {},
  };
}

export async function runAnswererLabel(
  args: AnswererLabelArgs,
  deps: AnswererLabelDeps,
): Promise<AnswererLabelOutcome> {
  const log = deps.log ?? console.log;
  const envMap = deps.env ?? process.env;
  const rootDir = deps.rootDir ?? ANSWERER_EVAL_ROOT;
  const p = answererEvalPaths(rootDir);
  const casesPath = p.cases(args.run);
  const labelsPath = p.labels(args.run);
  const goldPath = p.gold(args.run);
  const reviewPath = p.review(args.run);

  // Offline review-merge mode: no API keys needed, $0 spent.
  if (args.applyReview) {
    const existingReview = loadReview(args.run, rootDir);
    if (!existingReview) {
      throw new Error(`no review.json for run "${args.run}" at ${reviewPath} — run "bench answerer label --run ${args.run}" first`);
    }

    if (existsSync(casesPath) && existsSync(labelsPath)) {
      const cases = loadCases(args.run, rootDir);
      const labels = JSON.parse(readFileSync(labelsPath, "utf8")) as LabelsFile;
      const models = labels.models.length > 0 ? labels.models : args.models;
      const { gold, review } = buildGoldAndReview({
        run: args.run,
        models,
        cases,
        labels,
        existingReview,
      });
      writeJson(goldPath, gold);
      writeJson(reviewPath, review);
      log(
        `applied review.json -> ${goldPath}: ${gold.stats.goldCases}/${gold.stats.totalCases} gold (${gold.stats.unanimous} unanimous, ${gold.stats.verified} verified, ${gold.stats.humanAdjudicated} human; ${gold.stats.pendingReview} pending review)`,
      );
      return {
        run: args.run,
        models,
        stoppedForBudget: false,
        spent: 0,
        totalCost: labels.cost,
        judgeCallsMade: 0,
        judgeCallsSkipped: 0,
        stats: gold.stats,
        labelsPath,
        goldPath,
        reviewPath,
      };
    }

    if (existsSync(goldPath)) {
      const prevGold = loadGold(args.run, rootDir);
      const merged = mergeReviewIntoGold(prevGold, existingReview);
      writeJson(goldPath, merged.gold);
      log(
        `applied review.json -> ${goldPath}: +${merged.added} added, ${merged.updated} updated, ${merged.removed} removed (${merged.gold.stats.goldCases} gold, ${merged.pendingReview} pending review)`,
      );
      return {
        run: args.run,
        models: merged.gold.models.length > 0 ? merged.gold.models : args.models,
        stoppedForBudget: false,
        spent: 0,
        totalCost: 0,
        judgeCallsMade: 0,
        judgeCallsSkipped: 0,
        stats: merged.gold.stats,
        labelsPath,
        goldPath,
        reviewPath,
      };
    }

    throw new Error(
      `no labels.json or gold.json for run "${args.run}" — run "bench answerer label --run ${args.run}" first`,
    );
  }

  const cases = loadCases(args.run, rootDir);
  // Parse & validate any existing review.json up front so typos fail before spending money.
  const existingReview = loadReview(args.run, rootDir);
  const labels = loadOrInitLabels(labelsPath, args.run, args.models);
  const baseCost = labels.cost;
  const budget = new AnswererBudgetTracker(args.budget);

  const persistLabels = () => {
    labels.cost = baseCost + budget.spent.label;
    labels.updatedAt = new Date().toISOString();
    writeJson(labelsPath, labels);
  };

  // Identify pending (case, model) judge calls. Pre-verified cases (e.g. evals/snapshots.json) skip judge calls.
  interface JudgeJob {
    evalCase: AnswererEvalCase;
    model: string;
  }
  const pendingJobs: JudgeJob[] = [];
  let judgeCallsSkipped = 0;

  for (const evalCase of cases) {
    if (Array.isArray(evalCase.expect) && evalCase.expect.length > 0) {
      validateExpectList(evalCase.expect, evalCase.id);
      continue;
    }
    const savedCase = labels.cases[evalCase.id];
    for (const model of args.models) {
      if (savedCase?.[model]) {
        judgeCallsSkipped++;
      } else {
        pendingJobs.push({ evalCase, model });
      }
    }
  }

  // Preload all needed articles before initializing clients so missing files fail fast at $0.
  const articleCache = new Map<string, string>();
  for (const job of pendingJobs) {
    loadCaseArticle(job.evalCase, {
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

  log(
    `labeling ${cases.length} cases with ${args.models.length} judges (${pendingJobs.length} pending calls, ${judgeCallsSkipped} cached); budget $${args.budget.toFixed(2)}`,
  );

  let judgeCallsMade = 0;
  let stoppedForBudget = false;

  if (pendingJobs.length > 0) {
    const labelChat = budget.chatFor("label", baseChat!);
    try {
      await mapLimitSettled(pendingJobs, args.concurrency, async (job) => {
        const article = loadCaseArticle(job.evalCase, {
          privateArticlesDir: deps.privateArticlesDir,
          evalsArticlesDir: deps.evalsArticlesDir,
          cache: articleCache,
        });
        const evaluated = await evaluateAnswererCase({
          chat: labelChat,
          model: job.model,
          evalCase: job.evalCase,
          article,
        });
        const entry: JudgeAnswer = {
          model: job.model,
          ...evaluated,
        };
        const map = (labels.cases[job.evalCase.id] ??= {});
        map[job.model] = entry;
        judgeCallsMade++;
        persistLabels();
      });
    } catch (err) {
      persistLabels();
      if (err instanceof AnswererBudgetExceededError) {
        stoppedForBudget = true;
      } else {
        throw err;
      }
    }
  } else {
    persistLabels();
  }

  // Always rebuild gold.json + review.json from completed cases so partial runs are inspectable.
  const { gold, review } = buildGoldAndReview({
    run: args.run,
    models: args.models,
    cases,
    labels,
    existingReview,
  });
  writeJson(goldPath, gold);
  writeJson(reviewPath, review);

  if (stoppedForBudget) {
    log(
      `stopped for budget during labeling ($${budget.totalSpent().toFixed(4)} / $${args.budget.toFixed(2)}); ${gold.stats.goldCases} gold, ${gold.stats.pendingReview} pending review, ${gold.stats.incomplete} incomplete`,
    );
  } else {
    log(
      `wrote ${gold.stats.goldCases}/${gold.stats.totalCases} gold (${gold.stats.unanimous} unanimous, ${gold.stats.verified} verified, ${gold.stats.humanAdjudicated} human) -> ${goldPath}`,
    );
    log(
      `wrote ${review.entries.length} review entries (${gold.stats.pendingReview} pending adjudication) -> ${reviewPath}`,
    );
    log(`spent $${budget.totalSpent().toFixed(4)} in this run (total $${labels.cost.toFixed(4)})`);
  }

  return {
    run: args.run,
    models: [...args.models],
    stoppedForBudget,
    spent: budget.totalSpent(),
    totalCost: labels.cost,
    judgeCallsMade,
    judgeCallsSkipped,
    stats: gold.stats,
    labelsPath,
    goldPath,
    reviewPath,
  };
}
