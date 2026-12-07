import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { ChatClient } from "../../engine/chat";
import { type JevClient, TypeSafeJev } from "../../engine/jev";
import type { Provider } from "../../engine/models";
import type { RouteTable } from "../../engine/router";
import { parseGuesserSpec } from "../../engine/scoring";
import { SEASON } from "../config";
import { writeJson } from "../store";
import {
  AnswererBudgetExceededError,
  AnswererBudgetTracker,
  type AnswererPhase,
  mapLimitSettled,
} from "./budget";
import {
  type ClusterClassificationInput,
  chunkItems,
  classifyClusterBatch,
} from "./classify";
import { buildSemanticClusters, clusterTargetQuestions } from "./cluster";
import {
  defaultReadPrivateArticleSummary,
  extractTargetQuestionSets,
  loadSourceRunGames,
} from "./extract";
import { loadEvalSnapshotCandidates, loadHumanExportCandidates } from "./human";
import { type AnswererLabelArgs, type AnswererLabelOutcome, runAnswererLabel } from "./label";
import { type AnswererReportArgs, type AnswererReportOutcome, runAnswererReport } from "./report";
import { type AnswererRunArgs, type AnswererRunOutcome, runAnswererEval } from "./run";
import { sampleStratifiedCases } from "./sample";
import {
  AI_BUCKETS,
  ALL_BUCKETS,
  ANSWERER_EVAL_ROOT,
  type AiBucket,
  type ClusterRunState,
  type ClustersFile,
  DEFAULT_CLUSTER_BUDGET,
  DEFAULT_CLUSTER_CONCURRENCY,
  DEFAULT_CLUSTER_COUNT,
  DEFAULT_CLUSTER_MODEL,
  DEFAULT_JEV_BATCH_SIZE,
  DEFAULT_LABEL_BUDGET,
  DEFAULT_LABEL_CONCURRENCY,
  DEFAULT_LABEL_MODELS,
  DEFAULT_RUN_BUDGET,
  DEFAULT_RUN_CONCURRENCY,
  DEFAULT_SEED,
  type EvalBucket,
  type InspectableCluster,
  type SemanticCluster,
  answererEvalPaths,
  validateAnswererTier,
  validateRunName,
} from "./types";

export const ANSWERER_USAGE = [
  "usage:",
  "  bench answerer cluster --run <name> --sources <run1,run2> [--count 250] [--budget <usd>] [--cluster-model <id>] [--human-export <path>] [--concurrency 6] [--route <spec>] [--seed 20]",
  "  bench answerer label --run <name> [--models m1,m2,m3] [--budget <usd>] [--concurrency 6] [--route <spec>] [--apply-review]",
  "  bench answerer run --run <name> --models <m1[@effort],m2,...> [--tier standard] [--budget <usd>] [--concurrency 8] [--route <spec>]",
  "  bench answerer report --run <name>",
].join("\n");

export type AnswererCommand = "cluster" | "label" | "run" | "report";

export interface AnswererClusterArgs {
  command: "cluster";
  run: string;
  sources: string[];
  count: number;
  budget: number;
  clusterModel: string;
  humanExport?: string;
  concurrency: number;
  route?: string;
  seed: number;
}

export type AnswererArgs = AnswererClusterArgs | AnswererLabelArgs | AnswererRunArgs | AnswererReportArgs;

function parsePositiveInt(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`--${name} must be a positive integer (got ${raw})`);
  }
  return n;
}

function parsePositiveBudget(raw: string | undefined, fallback: number): number {
  const budget = raw !== undefined ? Number(raw) : fallback;
  if (!Number.isFinite(budget) || budget <= 0) {
    throw new Error(`--budget must be a positive number (got ${raw})`);
  }
  return budget;
}

function parseCsvList(raw: string | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of (raw ?? "").split(",")) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function parseAnswererArgs(argv: string[]): AnswererArgs {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  if (args.length === 0 || args[0]!.startsWith("-")) {
    throw new Error(`missing answerer subcommand (expected "cluster", "label", "run", or "report")\n${ANSWERER_USAGE}`);
  }
  const [command, ...rest] = args;

  switch (command) {
    case "cluster": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          run: { type: "string" },
          sources: { type: "string" },
          count: { type: "string" },
          budget: { type: "string" },
          "cluster-model": { type: "string", default: DEFAULT_CLUSTER_MODEL },
          "human-export": { type: "string" },
          concurrency: { type: "string" },
          route: { type: "string" },
          seed: { type: "string", default: String(DEFAULT_SEED) },
        },
      });
      if (positionals.length > 0) {
        throw new Error(`unexpected positional arguments: ${positionals.join(" ")}\n${ANSWERER_USAGE}`);
      }
      if (!values.run) {
        throw new Error(`--run is required\n${ANSWERER_USAGE}`);
      }
      const run = validateRunName(values.run);
      const sources = parseCsvList(values.sources);
      if (sources.length === 0) {
        throw new Error(
          `--sources is required (comma-separated run names under private/results/${SEASON}/)\n${ANSWERER_USAGE}`,
        );
      }
      const seed = Number(values.seed);
      if (!Number.isFinite(seed)) {
        throw new Error(`--seed must be a number (got ${values.seed})`);
      }
      return {
        command: "cluster",
        run,
        sources,
        count: parsePositiveInt(values.count, "count", DEFAULT_CLUSTER_COUNT),
        budget: parsePositiveBudget(values.budget, DEFAULT_CLUSTER_BUDGET),
        clusterModel: values["cluster-model"]!,
        humanExport: values["human-export"],
        concurrency: parsePositiveInt(values.concurrency, "concurrency", DEFAULT_CLUSTER_CONCURRENCY),
        route: values.route,
        seed,
      };
    }

    case "label": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          run: { type: "string" },
          models: { type: "string" },
          budget: { type: "string" },
          concurrency: { type: "string" },
          route: { type: "string" },
          "apply-review": { type: "boolean", default: false },
        },
      });
      if (positionals.length > 0) {
        throw new Error(`unexpected positional arguments: ${positionals.join(" ")}\n${ANSWERER_USAGE}`);
      }
      if (!values.run) {
        throw new Error(`--run is required\n${ANSWERER_USAGE}`);
      }
      const run = validateRunName(values.run);
      const models = values.models !== undefined ? parseCsvList(values.models) : [...DEFAULT_LABEL_MODELS];
      if (!values["apply-review"] && models.length < 2) {
        throw new Error(`--models requires at least 2 distinct judge models\n${ANSWERER_USAGE}`);
      }
      return {
        command: "label",
        run,
        models,
        budget: parsePositiveBudget(values.budget, DEFAULT_LABEL_BUDGET),
        concurrency: parsePositiveInt(values.concurrency, "concurrency", DEFAULT_LABEL_CONCURRENCY),
        route: values.route,
        applyReview: Boolean(values["apply-review"]),
      };
    }

    case "run": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          run: { type: "string" },
          models: { type: "string" },
          tier: { type: "string" },
          budget: { type: "string" },
          concurrency: { type: "string" },
          route: { type: "string" },
        },
      });
      if (positionals.length > 0) {
        throw new Error(`unexpected positional arguments: ${positionals.join(" ")}\n${ANSWERER_USAGE}`);
      }
      if (!values.run) {
        throw new Error(`--run is required\n${ANSWERER_USAGE}`);
      }
      const run = validateRunName(values.run);
      const models = parseCsvList(values.models);
      if (models.length === 0) {
        throw new Error(`--models is required (comma-separated candidate model IDs)\n${ANSWERER_USAGE}`);
      }
      for (const m of models) parseGuesserSpec(m);
      const tier = validateAnswererTier(values.tier);
      return {
        command: "run",
        run,
        models,
        ...(tier !== undefined ? { tier } : {}),
        budget: parsePositiveBudget(values.budget, DEFAULT_RUN_BUDGET),
        concurrency: parsePositiveInt(values.concurrency, "concurrency", DEFAULT_RUN_CONCURRENCY),
        route: values.route,
      };
    }

    case "report": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { run: { type: "string" } },
      });
      if (positionals.length > 0) {
        throw new Error(`unexpected positional arguments: ${positionals.join(" ")}\n${ANSWERER_USAGE}`);
      }
      if (!values.run) {
        throw new Error(`--run is required\n${ANSWERER_USAGE}`);
      }
      return { command: "report", run: validateRunName(values.run) };
    }

    default:
      throw new Error(`unknown answerer subcommand "${command}" (expected "cluster", "label", "run", or "report")\n${ANSWERER_USAGE}`);
  }
}

export type CreateBenchChatFn = (opts: {
  models: string[];
  route?: string;
  env?: Record<string, string | undefined>;
  factories?: Partial<Record<Provider, (apiKey: string) => ChatClient>>;
}) => { chat: ChatClient; routes: RouteTable; providers: Provider[]; summary: string };

export interface AnswererClusterDeps {
  createBenchChat: CreateBenchChatFn;
  env?: Record<string, string | undefined>;
  factories?: Partial<Record<Provider, (apiKey: string) => ChatClient>>;
  chat?: ChatClient;
  jev?: JevClient;
  rootDir?: string;
  resultsRoot?: string;
  privateArticlesDir?: string;
  snapshotsPath?: string;
  evalsArticlesDir?: string;
  season?: string;
  jevBatchSize?: number;
  maxClusterAttempts?: number;
  log?: (msg: string) => void;
}

export interface AnswererClusterOutcome {
  run: string;
  stoppedForBudget: boolean;
  stoppedPhase?: AnswererPhase;
  spent: number;
  totalCost: number;
  targetsTotal: number;
  targetsClustered: number;
  clustersTotal: number;
  clustersClassified: number;
  casesCount: number;
  bucketCounts?: Record<EvalBucket, number>;
  clustersPath: string;
  casesPath: string;
  statePath: string;
}

function loadOrInitClusterState(
  statePath: string,
  args: AnswererClusterArgs,
  season: string,
): ClusterRunState {
  if (existsSync(statePath)) {
    const prev = JSON.parse(readFileSync(statePath, "utf8")) as Partial<ClusterRunState>;
    return {
      run: args.run,
      season,
      sources: args.sources,
      clusterModel: args.clusterModel,
      cost: {
        cluster: prev.cost?.cluster ?? 0,
        classify: prev.cost?.classify ?? 0,
      },
      targets: prev.targets ?? {},
      classifications: prev.classifications ?? {},
    };
  }
  return {
    run: args.run,
    season,
    sources: args.sources,
    clusterModel: args.clusterModel,
    cost: { cluster: 0, classify: 0 },
    targets: {},
    classifications: {},
  };
}

export async function runAnswererCluster(
  args: AnswererClusterArgs,
  deps: AnswererClusterDeps,
): Promise<AnswererClusterOutcome> {
  const log = deps.log ?? console.log;
  const envMap = deps.env ?? process.env;
  const season = deps.season ?? SEASON;
  const rootDir = deps.rootDir ?? ANSWERER_EVAL_ROOT;
  const p = answererEvalPaths(rootDir);
  const statePath = p.clusterState(args.run);
  const clustersPath = p.clusters(args.run);
  const casesPath = p.cases(args.run);

  const budget = new AnswererBudgetTracker(args.budget);
  const state = loadOrInitClusterState(statePath, args, season);
  const baseClusterCost = state.cost.cluster;
  const baseClassifyCost = state.cost.classify;

  const persistState = () => {
    state.cost.cluster = baseClusterCost + budget.spent.cluster;
    state.cost.classify = baseClassifyCost + budget.spent.classify;
    writeJson(statePath, state);
  };

  // Load source benchmark runs (local files, free).
  const sourceRuns = args.sources.map((runName) => ({
    run: runName,
    games: loadSourceRunGames(runName, { resultsRoot: deps.resultsRoot, season }),
  }));

  const extracted = extractTargetQuestionSets(sourceRuns, {
    readArticleSummary: (targetId) => defaultReadPrivateArticleSummary(targetId, deps.privateArticlesDir),
  });

  log(
    `extracted ${extracted.stats.turnsExtracted} turns (${extracted.stats.normalizedQuestions} normalized questions) across ${extracted.targets.length} targets from ${extracted.stats.gamesRead} games (${extracted.stats.errorGamesSkipped} errors skipped); budget $${args.budget.toFixed(2)}`,
  );

  // Identify which targets still need LLM clustering.
  const uncachedTargets = extracted.targets.filter((ts) => {
    if (ts.groups.length <= 1) return false;
    const saved = state.targets[ts.target.id];
    return !saved || saved.fingerprint !== ts.fingerprint || saved.clusterModel !== args.clusterModel;
  });

  // Ensure trivial 0/1-question targets are recorded without any LLM call.
  for (const ts of extracted.targets) {
    if (ts.groups.length <= 1) {
      state.targets[ts.target.id] = {
        fingerprint: ts.fingerprint,
        clusterModel: args.clusterModel,
        partition: ts.groups.length === 1 ? [[1]] : [],
      };
    }
  }

  // Initialize ChatClient and JevClient up front when needed so missing API keys fail fast before spending.
  let baseChat: ChatClient | undefined = deps.chat;
  if (!baseChat && uncachedTargets.length > 0) {
    const created = deps.createBenchChat({
      models: [args.clusterModel],
      route: args.route,
      env: envMap,
      factories: deps.factories,
    });
    baseChat = created.chat;
    log(`routes: ${created.summary}`);
  }

  // Jev is needed unless every cluster is already cached (only knowable after clustering if uncachedTargets > 0).
  let baseJev: JevClient | undefined = deps.jev;
  const mightNeedJev = uncachedTargets.length > 0 || extracted.targets.length > 0;
  if (!baseJev && mightNeedJev) {
    const jevKey = envMap.JEV_API_KEY;
    if (!jevKey) {
      // Only fail fast if we actually have uncached clustering or uncached classification work.
      const hasUncachedWork =
        uncachedTargets.length > 0 ||
        extracted.targets.some((ts) => {
          const saved = state.targets[ts.target.id];
          if (!saved) return true;
          const clusters = buildSemanticClusters(ts, saved.partition);
          return clusters.some((c) => state.classifications[c.clusterId]?.canonical !== c.canonical);
        });
      if (hasUncachedWork) {
        throw new Error("JEV_API_KEY is not set (required for Jev bucket classification)");
      }
    } else {
      baseJev = new TypeSafeJev(jevKey);
    }
  }

  // Phase 1: Per-target semantic clustering (1 LLM call per uncached target).
  if (uncachedTargets.length > 0) {
    const clusterChat = budget.chatFor("cluster", baseChat!);
    try {
      await mapLimitSettled(uncachedTargets, args.concurrency, async (ts) => {
        const partition = await clusterTargetQuestions({
          client: clusterChat,
          model: args.clusterModel,
          target: ts.target,
          groups: ts.groups,
          maxAttempts: deps.maxClusterAttempts,
        });
        state.targets[ts.target.id] = {
          fingerprint: ts.fingerprint,
          clusterModel: args.clusterModel,
          partition,
        };
        for (const key of Object.keys(state.classifications)) {
          if (key.startsWith(`${ts.target.id}__`)) {
            delete state.classifications[key];
          }
        }
        persistState();
      });
    } catch (err) {
      persistState();
      if (err instanceof AnswererBudgetExceededError) {
        const clusteredNow = extracted.targets.filter(
          (ts) =>
            state.targets[ts.target.id]?.fingerprint === ts.fingerprint &&
            state.targets[ts.target.id]?.clusterModel === args.clusterModel,
        ).length;
        log(
          `stopped for budget during clustering ($${budget.totalSpent().toFixed(4)} / $${args.budget.toFixed(2)}); ${clusteredNow}/${extracted.targets.length} targets clustered`,
        );
        return {
          run: args.run,
          stoppedForBudget: true,
          stoppedPhase: err.phase,
          spent: budget.totalSpent(),
          totalCost: state.cost.cluster + state.cost.classify,
          targetsTotal: extracted.targets.length,
          targetsClustered: clusteredNow,
          clustersTotal: 0,
          clustersClassified: Object.keys(state.classifications).length,
          casesCount: 0,
          clustersPath,
          casesPath,
          statePath,
        };
      }
      throw err;
    }
  } else {
    persistState();
  }

  // Build semantic clusters with transcript signals across all targets.
  const summaryByTarget = new Map<string, string>(extracted.targets.map((ts) => [ts.target.id, ts.summary]));
  const allClusters: SemanticCluster[] = [];
  for (const ts of extracted.targets) {
    const saved = state.targets[ts.target.id]!;
    allClusters.push(...buildSemanticClusters(ts, saved.partition));
  }

  // Phase 2: Batched Jev bucket classification.
  const uncachedClusters = allClusters.filter(
    (c) => state.classifications[c.clusterId]?.canonical !== c.canonical,
  );

  if (uncachedClusters.length > 0) {
    const classifyJev = budget.jevFor("classify", baseJev!);
    const inputs: ClusterClassificationInput[] = uncachedClusters.map((c) => ({
      clusterId: c.clusterId,
      target: c.target.title,
      category: c.target.category,
      target_summary: summaryByTarget.get(c.target.id) ?? "",
      question: c.canonical,
      avg_turn: c.avgTurn,
    }));
    const batches = chunkItems(inputs, deps.jevBatchSize ?? DEFAULT_JEV_BATCH_SIZE);

    try {
      await mapLimitSettled(batches, args.concurrency, async (batch) => {
        const { results } = await classifyClusterBatch(classifyJev, batch);
        const byId = new Map(batch.map((b) => [b.clusterId, b]));
        for (const r of results) {
          state.classifications[r.clusterId] = {
            canonical: byId.get(r.clusterId)!.question,
            bucket: r.bucket,
            confidence: r.confidence,
          };
        }
        persistState();
      });
    } catch (err) {
      persistState();
      if (err instanceof AnswererBudgetExceededError) {
        const classifiedNow = allClusters.filter(
          (c) => state.classifications[c.clusterId]?.canonical === c.canonical,
        ).length;
        log(
          `stopped for budget during Jev classification ($${budget.totalSpent().toFixed(4)} / $${args.budget.toFixed(2)}); ${classifiedNow}/${allClusters.length} clusters classified`,
        );
        return {
          run: args.run,
          stoppedForBudget: true,
          stoppedPhase: err.phase,
          spent: budget.totalSpent(),
          totalCost: state.cost.cluster + state.cost.classify,
          targetsTotal: extracted.targets.length,
          targetsClustered: extracted.targets.length,
          clustersTotal: allClusters.length,
          clustersClassified: classifiedNow,
          casesCount: 0,
          clustersPath,
          casesPath,
          statePath,
        };
      }
      throw err;
    }
  }

  // Attach classified buckets & build inspectable clusters.json.
  const aiBucketCounts: Record<AiBucket, number> = {
    simple_factual: 0,
    nuance_trap: 0,
    absence_negative: 0,
    compound_or: 0,
    context_followup: 0,
  };
  let hardDisagreementClusters = 0;
  let softDisagreementClusters = 0;

  const inspectableClusters: InspectableCluster[] = allClusters.map((c) => {
    const cls = state.classifications[c.clusterId]!;
    c.bucket = cls.bucket;
    c.bucketConfidence = cls.confidence;
    aiBucketCounts[cls.bucket]++;
    if (c.disagreement === "hard") hardDisagreementClusters++;
    else if (c.disagreement === "soft") softDisagreementClusters++;

    return {
      clusterId: c.clusterId,
      target: c.target,
      article: c.article,
      articleSource: c.articleSource,
      canonical: c.canonical,
      questionIds: c.questionIds,
      memberQuestions: c.memberQuestions,
      memberCount: c.memberCount,
      answerCounts: c.answerCounts,
      disagreement: c.disagreement,
      notSureRate: Number(c.notSureRate.toFixed(4)),
      avgTurn: Number(c.avgTurn.toFixed(2)),
      bucket: cls.bucket,
      bucketConfidence: cls.confidence,
      turns: c.turns.map(({ run, gameId, turn, question, answer }) => ({
        run,
        gameId,
        turn,
        question,
        answer,
      })),
    };
  });

  persistState();

  const clustersFile: ClustersFile = {
    run: args.run,
    season,
    sources: args.sources,
    clusterModel: args.clusterModel,
    generatedAt: new Date().toISOString(),
    stats: {
      gamesRead: extracted.stats.gamesRead,
      errorGamesSkipped: extracted.stats.errorGamesSkipped,
      turnsExtracted: extracted.stats.turnsExtracted,
      targets: extracted.targets.length,
      normalizedQuestions: extracted.stats.normalizedQuestions,
      clusters: allClusters.length,
      hardDisagreementClusters,
      softDisagreementClusters,
      bucketCounts: aiBucketCounts,
    },
    cost: {
      cluster: state.cost.cluster,
      classify: state.cost.classify,
      total: state.cost.cluster + state.cost.classify,
    },
    clusters: inspectableClusters,
  };
  writeJson(clustersPath, clustersFile);

  // Bucket 6: evals/snapshots.json + optional --human-export <json>.
  const snapshotCandidates = loadEvalSnapshotCandidates({
    snapshotsPath: deps.snapshotsPath,
    articlesDir: deps.evalsArticlesDir,
  });
  const seenHumanKeys = new Set(snapshotCandidates.map((c) => c.dedupeKey));
  const humanCandidates = [...snapshotCandidates];

  if (args.humanExport) {
    const exported = loadHumanExportCandidates(args.humanExport, {
      privateArticlesDir: deps.privateArticlesDir,
      evalsArticlesDir: deps.evalsArticlesDir,
      existingDedupeKeys: seenHumanKeys,
    });
    humanCandidates.push(...exported.candidates);
    log(
      `loaded ${exported.candidates.length} human-export turns from ${exported.gamesRead} games (${exported.skippedMissingArticle} skipped: missing local article)`,
    );
  }

  // Stratified sampling -> cases.json (strictly 1 entry per cluster).
  const sampled = sampleStratifiedCases({
    aiClusters: allClusters,
    humanCandidates,
    count: args.count,
    seed: args.seed,
  });
  writeJson(casesPath, sampled.cases);

  const bucketSummary = ALL_BUCKETS.map((b) => `${b}=${sampled.bucketCounts[b]}`).join(", ");
  log(
    `wrote ${allClusters.length} clusters (${hardDisagreementClusters} hard, ${softDisagreementClusters} soft disagreement) -> ${clustersPath}`,
  );
  log(`wrote ${sampled.cases.length} cases [${bucketSummary}] -> ${casesPath}`);
  log(
    `spent $${budget.totalSpent().toFixed(4)} in this run (total $${(state.cost.cluster + state.cost.classify).toFixed(4)})`,
  );

  return {
    run: args.run,
    stoppedForBudget: false,
    spent: budget.totalSpent(),
    totalCost: state.cost.cluster + state.cost.classify,
    targetsTotal: extracted.targets.length,
    targetsClustered: extracted.targets.length,
    clustersTotal: allClusters.length,
    clustersClassified: allClusters.length,
    casesCount: sampled.cases.length,
    bucketCounts: sampled.bucketCounts,
    clustersPath,
    casesPath,
    statePath,
  };
}

export type AnswererOutcome =
  | AnswererClusterOutcome
  | AnswererLabelOutcome
  | AnswererRunOutcome
  | AnswererReportOutcome;

export async function runAnswerer(args: AnswererArgs, deps: AnswererClusterDeps): Promise<AnswererOutcome> {
  switch (args.command) {
    case "cluster":
      return runAnswererCluster(args, deps);
    case "label":
      return runAnswererLabel(args, deps);
    case "run":
      return runAnswererEval(args, deps);
    case "report":
      return runAnswererReport(args, { rootDir: deps.rootDir, log: deps.log });
  }
}

export * from "./budget";
export * from "./classify";
export * from "./cluster";
export * from "./eval";
export * from "./extract";
export * from "./human";
export * from "./label";
export * from "./report";
export * from "./run";
export * from "./sample";
export * from "./types";
