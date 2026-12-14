import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { checkAnswers } from "../engine/accuracy";
import { AnthropicClient } from "../engine/anthropic";
import type { ChatClient, KeyError } from "../engine/chat";
import { GoogleClient } from "../engine/google";
import { TypeSafeJev } from "../engine/jev";
import { classifyCategory } from "../engine/judge";
import type { Provider } from "../engine/models";
import { OpenAIClient } from "../engine/openai";
import { OpenRouterClient } from "../engine/openrouter";
import { type RouteTable, RoutingChatClient, parseRouteOverrides, resolveProvider } from "../engine/router";
import { MAX_TURNS } from "../engine/rules";
import { type LeaderboardRow, formatGuesserKey, leaderboard, parseGuesserSpec } from "../engine/scoring";
import type { GameResult } from "../engine/types";
import { annualViews, fetchArticle, fetchRedirects } from "../engine/wiki";
import { ANSWERER, BENCH_ROUTES, GUESSERS, SEASON, parseBenchGuesserSpec, paths } from "./config";
import { parseAdversarialArgs, runAdversarial } from "./adversarial";
import { parseAnswererArgs, runAnswerer } from "./answerer";
import {
  type CostBaseline,
  type RunCostEstimate,
  compareRuns,
  costBaselineFromLeaderboard,
  costBaselineFromResults,
  estimateRunCost,
  formatComparison,
  formatDryRun,
  formatPairedEffortReport,
  mergeResultsPreferPrimary,
  pairedEffortReport,
} from "./compare";
import { parseImportArgs, runImport } from "./import";
import { parseRepeatsArgs, runRepeats, toJobs } from "./repeats";
import { type Job, pendingJobs, runJobs } from "./runner";
import {
  type BenchScopeOpts,
  type BenchStore,
  loadResults,
  loadTargets,
  resolveBenchStore,
  resultPath,
  writeJson,
} from "./store";
import { describeSample, stratify } from "./stratify";
import { uploadMain } from "./upload";

export const PROVIDER_ENV: Record<Provider, string> = {
  openrouter: "OPENROUTER_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  google: "GEMINI_API_KEY",
};

const defaultFactory: Record<Provider, (apiKey: string) => ChatClient> = {
  openrouter: (apiKey) => new OpenRouterClient({ apiKey, headers: { "X-Title": "Twenty Questions Benchmark" } }),
  openai: (apiKey) => new OpenAIClient({ apiKey }),
  anthropic: (apiKey) => new AnthropicClient({ apiKey }),
  google: (apiKey) => new GoogleClient({ apiKey }),
};

export function formatRouteSummary(models: string[], routes: RouteTable): string {
  const unique = [...new Set(models)];
  const byVendor = new Map<string, Array<{ model: string; provider: Provider }>>();
  for (const model of unique) {
    const provider = resolveProvider(model, routes);
    const vendor = model.includes("/") ? model.split("/")[0]! : model;
    const list = byVendor.get(vendor);
    if (list) list.push({ model, provider });
    else byVendor.set(vendor, [{ model, provider }]);
  }
  const parts: string[] = [];
  for (const [vendor, entries] of byVendor) {
    const providers = new Set(entries.map((e) => e.provider));
    if (providers.size === 1) parts.push(`${vendor}=${entries[0]!.provider}`);
    else for (const e of entries) parts.push(`${e.model}=${e.provider}`);
  }
  return parts.join(", ");
}

export function createBenchChat(opts: {
  models: string[];
  route?: string;
  env?: Record<string, string | undefined>;
  factories?: Partial<Record<Provider, (apiKey: string) => ChatClient>>;
}): { chat: RoutingChatClient; routes: RouteTable; providers: Provider[]; summary: string } {
  const routes = opts.route !== undefined ? parseRouteOverrides(opts.route, BENCH_ROUTES) : BENCH_ROUTES;
  const uniqueModels = [...new Set(opts.models)];
  const modelsByProvider = new Map<Provider, string[]>();
  for (const model of uniqueModels) {
    const provider = resolveProvider(model, routes);
    const list = modelsByProvider.get(provider);
    if (list) list.push(model);
    else modelsByProvider.set(provider, [model]);
  }

  const envMap = opts.env ?? process.env;
  const clients: Partial<Record<Provider, ChatClient>> = {};
  for (const [provider, reqModels] of modelsByProvider) {
    const envVar = PROVIDER_ENV[provider];
    const apiKey = envMap[envVar];
    if (!apiKey) {
      throw new Error(`${envVar} is not set (required for "${provider}" route used by ${reqModels.join(", ")})`);
    }
    const make = opts.factories?.[provider] ?? defaultFactory[provider];
    clients[provider] = make(apiKey);
  }

  const chat = new RoutingChatClient(routes, clients);
  chat.assertReady(uniqueModels);
  return {
    chat,
    routes,
    providers: [...modelsByProvider.keys()],
    summary: formatRouteSummary(uniqueModels, routes),
  };
}

const env = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function snapshot(opts: {
  force: boolean;
  store: BenchStore;
  classify: boolean;
  targets?: string;
  stratify?: number;
}) {
  const { force, store, classify } = opts;
  const targets = store.loadTargets();
  const listed = opts.targets
    ? opts.targets.split(",").map((id) => targets.find((t) => t.id === id) ?? fail(`unknown target ${id}`))
    : targets;
  const selected = opts.stratify !== undefined ? stratify(listed, opts.stratify) : listed;
  const jev = classify ? new TypeSafeJev(env("JEV_API_KEY")) : undefined;
  for (const t of selected) {
    if (t.revid && existsSync(store.articlePath(t)) && !force) continue;
    const article = await fetchArticle(t.title, fetch, { rejectDisambiguation: true });
    t.title = article.title;
    t.revid = article.revid;
    const wikiRedirects = await fetchRedirects(article.title);
    const mergedRedirects = [...new Set([...(t.redirects ?? []), ...wikiRedirects].filter((r) => r && r !== article.title))];
    t.redirects = mergedRedirects;
    t.annualViews = await annualViews(article.title, 2026).catch(() => t.annualViews);
    let flag = "";
    if (jev) {
      const c = await classifyCategory(jev, article.title, article.summary);
      t.jevCategory = c.category ?? "unsupported";
      t.jevConfidence = c.confidence;
      flag = t.jevCategory === t.category ? "" : `   <-- Jev says ${t.jevCategory}`;
    }
    mkdirSync(store.articleDir(t), { recursive: true });
    writeFileSync(store.articlePath(t), article.markdown);
    console.log(`${t.id.padEnd(22)} rev ${t.revid}  ${String(t.redirects.length).padStart(3)} redirects  ${article.markdown.split("\n").length} lines${flag}`);
    store.saveTargets(targets);
    await sleep(500);
  }
}

export function loadCostBaseline(store: BenchStore, baselineRun = "full-1"): CostBaseline {
  if (store.isExternal) {
    const extResults = store.loadResults(baselineRun);
    if (extResults.length > 0) {
      return costBaselineFromResults(extResults, `${store.suite ?? "suite"}/${baselineRun} results`);
    }
  }
  const seasonResults = loadResults(baselineRun);
  if (seasonResults.length > 0) {
    return costBaselineFromResults(seasonResults, `${SEASON}/${baselineRun} results`);
  }
  const lbPath = join(paths.webData, SEASON, baselineRun, "leaderboard.json");
  if (existsSync(lbPath)) {
    const data = JSON.parse(readFileSync(lbPath, "utf8")) as {
      privateTargets?: number;
      targets?: number;
      rows: LeaderboardRow[];
    };
    return costBaselineFromLeaderboard(data, `${SEASON}/${baselineRun} leaderboard.json`);
  }
  return { source: "none", profiles: new Map() };
}

export interface RunBenchResult {
  spent: number;
  results: GameResult[];
  stoppedForBudget: boolean;
  keyError?: KeyError;
  dryRun?: {
    totalJobs: number;
    pendingJobs: Job[];
    estimate: RunCostEstimate;
  };
}

export async function runBench(
  args: {
    run: string;
    guessers?: string;
    targets?: string;
    trials: number;
    budget: number;
    concurrency: number;
    route?: string;
    answerer?: string;
    stratify?: number;
    suite?: string;
    targetsFile?: string;
    revealCategory?: boolean;
    maxTurns?: number;
    freshTurns?: boolean;
    dryRun?: boolean;
    baseline?: string;
    // Exactly these games, in place of targets × guessers × trials.
    jobs?: Job[];
  },
  deps: {
    loadTargets?: typeof loadTargets;
    runJobs?: typeof runJobs;
    store?: BenchStore;
    env?: Record<string, string | undefined>;
    factories?: Partial<Record<Provider, (apiKey: string) => ChatClient>>;
    jev?: TypeSafeJev;
    log?: (msg: string) => void;
    costBaseline?: CostBaseline;
    resultPath?: typeof resultPath;
  } = {},
): Promise<RunBenchResult> {
  const log = deps.log ?? console.log;
  const envMap = deps.env ?? process.env;
  const store = deps.store ?? resolveBenchStore({ suite: args.suite, targetsFile: args.targetsFile });
  const answererSpec = parseGuesserSpec(args.answerer ?? ANSWERER);
  const answerer = formatGuesserKey(answererSpec.model, answererSpec.effort);
  if (answerer !== ANSWERER && args.run === "main") fail("--answerer needs its own --run name, or it would reuse main's results");
  const maxTurns = args.maxTurns ?? MAX_TURNS;
  if (!Number.isInteger(maxTurns) || maxTurns < 1) fail(`--max-turns needs a positive integer, got ${args.maxTurns}`);
  const revealCategory = args.revealCategory ?? true;
  const all = (deps.loadTargets ?? (() => store.loadTargets()))();
  const listed = args.targets ? args.targets.split(",").map((id) => all.find((t) => t.id === id) ?? fail(`unknown target ${id}`)) : all;
  const targets = args.stratify !== undefined ? stratify(listed, args.stratify) : listed;
  if (args.stratify !== undefined) for (const line of describeSample(targets)) log(line);
  const guesserSpecs: ReturnType<typeof parseBenchGuesserSpec>[] = args.jobs
    ? args.jobs.map((j) => ({ model: j.guesser }))
    : (args.guessers ? args.guessers.split(",") : [...GUESSERS]).map(parseBenchGuesserSpec);
  const jobs: Job[] = [...(args.jobs ?? [])];
  for (let trial = 1; !args.jobs && trial <= args.trials; trial++)
    for (const target of targets)
      for (const g of guesserSpecs)
        jobs.push({
          target,
          guesser: g.model,
          ...(g.effort !== undefined ? { effort: g.effort } : {}),
          ...(g.effortSchedule !== undefined ? { effortSchedule: g.effortSchedule } : {}),
          trial,
        });

  const metaPath = store.runMetaPath(args.run);
  if (args.freshTurns) {
    log("fresh turns: public transcript only (cost estimates use historical tool-loop games)");
    if (args.run === "main" || store.loadResults(args.run).some((g) => !g.freshTurns)) {
      throw new Error("Use a separate --run name for --fresh-turns");
    }
  }
  if (args.dryRun) {
    const routes = args.route !== undefined ? parseRouteOverrides(args.route, BENCH_ROUTES) : BENCH_ROUTES;
    const routeSummary = formatRouteSummary([...guesserSpecs.map((g) => g.model), answererSpec.model], routes);
    const pathOf = deps.resultPath ?? (store.isExternal ? (t, run, id) => store.resultPath(t, run, id) : resultPath);
    const pending = pendingJobs(args.run, jobs, pathOf);
    const baseline = deps.costBaseline ?? loadCostBaseline(store, args.baseline ?? "full-1");
    const projectedTargets =
      jobs.length === 0
        ? args.stratify !== undefined
          ? Math.min(args.stratify, baseline.defaultTargetCount ?? args.stratify)
          : baseline.defaultTargetCount
        : undefined;
    const estimate = estimateRunCost(pending, baseline, {
      armSpecs: guesserSpecs,
      trials: args.trials,
      maxTurns,
      ...(projectedTargets ? { projectionTargets: projectedTargets } : {}),
    });
    for (const line of formatDryRun({
      run: args.run,
      totalJobs: jobs.length,
      pendingJobs: pending,
      estimate,
      trials: args.trials,
      answerer,
      routeSummary,
      ...(args.budget > 0 ? { budget: args.budget } : {}),
      maxTurns,
    })) {
      log(line);
    }
    return { spent: 0, results: [], stoppedForBudget: false, dryRun: { totalJobs: jobs.length, pendingJobs: pending, estimate } };
  }

  const { chat, summary } = createBenchChat({
    models: [...guesserSpecs.map((g) => g.model), answererSpec.model],
    route: args.route,
    env: envMap,
    factories: deps.factories,
  });
  const jevKey = envMap.JEV_API_KEY;
  const jev = deps.jev ?? new TypeSafeJev(jevKey || fail("JEV_API_KEY is not set"));
  log(`${jobs.length} games, budget $${args.budget}, concurrency ${args.concurrency}`);
  log(`routes: ${summary}`);
  if (store.isExternal) log(`suite: ${store.suite ?? store.targetsFile}`);
  if (answerer !== ANSWERER) log(`answerer: ${answerer}`);
  if (maxTurns !== MAX_TURNS) log(`maxTurns: ${maxTurns}`);
  if (!revealCategory) log(`revealCategory: false`);
  const r = await (deps.runJobs ?? runJobs)({
    run: args.run,
    jobs,
    budget: args.budget,
    concurrency: args.concurrency,
    chat,
    jev,
    log,
    ...(answerer !== ANSWERER ? { answerer } : {}),
    ...(revealCategory !== true ? { revealCategory } : {}),
    ...(maxTurns !== MAX_TURNS ? { maxTurns } : {}),
    ...(args.freshTurns ? { freshTurns: true } : {}),
    ...(store.isExternal || args.freshTurns || existsSync(metaPath) ? { runMetaPath: metaPath } : {}),
    ...(store.isExternal
      ? {
          loadArticle: (t) => store.loadArticle(t),
          resultPath: (t, run, id) => store.resultPath(t, run, id),
        }
      : {}),
  });
  const stopNote = r.keyError
    ? ` (stopped: ${r.keyError.problem})`
    : r.stoppedForBudget
      ? " (stopped: budget reached)"
      : "";
  log(`\nspent $${r.spent.toFixed(2)} on ${r.results.length} games${stopNote}`);
  return r;
}

export async function runRepeatsCommand(
  args: ReturnType<typeof parseRepeatsArgs>,
  deps: Parameters<typeof runBench>[1] & Parameters<typeof runRepeats>[1] = {},
): Promise<RunBenchResult | undefined> {
  const log = deps.log ?? console.log;
  const store = deps.store ?? resolveBenchStore({ suite: args.suite, targetsFile: args.targetsFile });
  const planned = runRepeats(args, { ...deps, store });
  if (!args.play) return;
  const jobs = toJobs(planned, store.loadTargets());
  if (jobs.length < planned.length) log(`skipping ${planned.length - jobs.length} games on targets no longer in the list`);
  if (!jobs.length) {
    log("nothing to play");
    return;
  }
  const { into: run, budget, concurrency, route, suite, targetsFile } = args;
  return runBench({ run, jobs, budget: budget!, concurrency, route, suite, targetsFile, trials: 0 }, { ...deps, store });
}

function fail(msg: string): never {
  throw new Error(msg);
}

export function buildReplaySummaries(publicGames: GameResult[]) {
  return publicGames.map(({ id, guesser, guesserEffort, guesserEffortSchedule, target, outcome, turnsUsed }) => ({
    id,
    guesser,
    ...(guesserEffort !== undefined ? { guesserEffort } : {}),
    ...(guesserEffortSchedule !== undefined ? { guesserEffortSchedule } : {}),
    target,
    outcome,
    turnsUsed,
  }));
}

export function formatLeaderboardLine(r: LeaderboardRow): string {
  const label = formatGuesserKey(r.guesser, r.effort, r.effortSchedule);
  const ci = r.winRateCi95 !== null ? ` ±${Math.round(r.winRateCi95 * 100)}%`.padEnd(6) : "      ";
  return `${label.padEnd(34)} win ${(r.winRate * 100).toFixed(0).padStart(3)}%${ci}  turns ${r.avgTurns.toFixed(1).padStart(4)}  $${r.guesserCostPerGame.toFixed(3)}/game  forfeits ${r.forfeits} errors ${r.errors}`;
}

function aggregate(runName: string, store: BenchStore) {
  const results = store.loadResults(runName);
  const rows = leaderboard(results);
  const targets = store.loadTargets();
  const out = store.reportDir(runName);
  const publicGames = results.filter((r) => !r.private);
  const maxTurnsVals = [...new Set(results.map((r) => r.maxTurns ?? MAX_TURNS))];
  const revealVals = [...new Set(results.map((r) => r.revealCategory))];
  if (store.isExternal) {
    writeJson(join(out, "leaderboard.json"), {
      suite: store.suite ?? store.targetsFile,
      run: runName,
      generatedAt: new Date().toISOString(),
      answerer: results[0]?.answerer,
      maxTurns: maxTurnsVals.length === 1 ? maxTurnsVals[0] : maxTurnsVals,
      revealCategory: revealVals.length === 1 ? revealVals[0] : revealVals,
      games: results.length,
      targets: targets.length,
      rows,
      replays: buildReplaySummaries(publicGames),
    });
  } else {
    writeJson(join(out, "leaderboard.json"), {
      season: SEASON,
      run: runName,
      generatedAt: new Date().toISOString(),
      answerer: results[0]?.answerer,
      games: results.length,
      rows,
      replays: buildReplaySummaries(publicGames),
      privateTargets: targets.filter((t) => t.private).length,
    });
    for (const g of publicGames) writeJson(join(out, "games", `${g.id}.json`), { ...g, private: undefined });
    writeJson(join(paths.webData, "index.json"), { latest: { season: SEASON, run: runName } });
  }
  for (const r of rows) {
    console.log(formatLeaderboardLine(r));
  }
}

function readErrorRate(runName: string, store: BenchStore): number | null | undefined {
  const file = join(store.reportDir(runName), "accuracy.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { errorRate: number | null }).errorRate : undefined;
}

function compare(base: string, alt: string, baseStore: BenchStore, altStore: BenchStore) {
  const accBase = readErrorRate(base, baseStore);
  const accAlt = readErrorRate(alt, altStore);
  const accuracy = accBase !== undefined || accAlt !== undefined ? { base: accBase, alt: accAlt } : undefined;
  for (const line of formatComparison(compareRuns(baseStore.loadResults(base), altStore.loadResults(alt), accuracy), { base, alt })) {
    console.log(line);
  }
}

export function comparePaired(
  opts: { run: string; baseline?: string; arms?: string },
  store: BenchStore,
  log: (msg: string) => void = console.log,
) {
  const primary = store.loadResults(opts.run);
  const combined = opts.baseline ? mergeResultsPreferPrimary(primary, store.loadResults(opts.baseline)) : primary;
  const requestedArms = opts.arms ? opts.arms.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  const report = pairedEffortReport(combined, requestedArms);
  for (const line of formatPairedEffortReport(report)) log(line);
  return report;
}

async function accuracy(runName: string, fraction: number, store: BenchStore) {
  const results = store.loadResults(runName).filter((r) => r.outcome !== "error");
  const targets = new Map(store.loadTargets().map((t) => [t.id, t]));
  const articles = new Map([...targets.values()].filter((t) => existsSync(store.articlePath(t))).map((t) => [t.id, store.loadArticle(t)]));
  const r = await checkAnswers(new TypeSafeJev(env("JEV_API_KEY")), results, articles, fraction);
  writeJson(join(store.reportDir(runName), "accuracy.json"), { errorRate: r.errorRate, checked: r.checks.length, cost: r.usage.cost });
  writeJson(store.accuracyDetailPath(runName), r.checks);
  console.log(`checked ${r.checks.length} answers, Jev disagrees on ${((r.errorRate ?? 0) * 100).toFixed(1)}%, cost $${r.usage.cost.toFixed(4)}`);
  for (const c of r.checks.filter((c) => !c.agrees)) console.log(`  ${c.gameId} T${c.turn}: ${c.question} -> ${c.answer}, Jev ${c.jevAnswer} (${c.jevConfidence.toFixed(2)})`);
}

export function parseBenchArgs(argv: string[]) {
  const [cmd, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      run: { type: "string", default: "main" },
      guessers: { type: "string" },
      targets: { type: "string" },
      trials: { type: "string", default: "2" },
      budget: { type: "string" },
      concurrency: { type: "string", default: "4" },
      fraction: { type: "string", default: "0.1" },
      route: { type: "string" },
      answerer: { type: "string" },
      stratify: { type: "string" },
      base: { type: "string" },
      alt: { type: "string" },
      baseline: { type: "string" },
      paired: { type: "boolean", default: false },
      arms: { type: "string" },
      "fresh-turns": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      suite: { type: "string" },
      "alt-suite": { type: "string" },
      "targets-file": { type: "string" },
      "no-reveal-category": { type: "boolean", default: false },
      "max-turns": { type: "string" },
      classify: { type: "boolean" },
      force: { type: "boolean", default: false },
    },
  });
  return { cmd, values };
}

async function main(argv = process.argv.slice(2)) {
  if (argv[0] === "--") argv = argv.slice(1);
  if (argv[0] === "adversarial") {
    const advArgs = parseAdversarialArgs(argv.slice(1));
    await runAdversarial(advArgs, { createBenchChat });
    return;
  }
  if (argv[0] === "answerer") {
    const ansArgs = parseAnswererArgs(argv.slice(1));
    await runAnswerer(ansArgs, { createBenchChat });
    return;
  }
  if (argv[0] === "repeats") {
    const r = await runRepeatsCommand(parseRepeatsArgs(argv.slice(1)));
    if (r?.keyError) process.exitCode = 1;
    return;
  }
  if (argv[0] === "upload") {
    await uploadMain(argv.slice(1));
    return;
  }
  if (argv[0] === "import") {
    await runImport(parseImportArgs(argv.slice(1)));
    return;
  }
  const { cmd, values } = parseBenchArgs(argv);
  const scopeOpts: BenchScopeOpts = { suite: values.suite, targetsFile: values["targets-file"] };
  const store = resolveBenchStore(scopeOpts);
  switch (cmd) {
    case "snapshot":
      await snapshot({
        force: values.force!,
        store,
        classify: values.classify ?? !store.isExternal,
        targets: values.targets,
        stratify: values.stratify !== undefined ? Number(values.stratify) : undefined,
      });
      break;
    case "run": {
      const dryRun = values["dry-run"]!;
      if (!dryRun && !values.budget) fail("--budget is required");
      const r = await runBench({
        run: values.run!,
        guessers: values.guessers,
        targets: values.targets,
        trials: Number(values.trials),
        budget: values.budget !== undefined ? Number(values.budget) : 0,
        concurrency: Number(values.concurrency),
        route: values.route,
        answerer: values.answerer,
        stratify: values.stratify !== undefined ? Number(values.stratify) : undefined,
        suite: values.suite,
        targetsFile: values["targets-file"],
        revealCategory: !values["no-reveal-category"],
        maxTurns: values["max-turns"] !== undefined ? Number(values["max-turns"]) : undefined,
        freshTurns: values["fresh-turns"],
        dryRun,
        baseline: values.baseline,
      });
      if ("keyError" in r && r.keyError) process.exitCode = 1;
      break;
    }
    case "compare": {
      if (values.paired) {
        comparePaired({ run: values.run!, baseline: values.baseline, arms: values.arms }, store);
        break;
      }
      if (!values.base || !values.alt) fail("--base and --alt are required (or pass --paired --run name)");
      const altStore = values["alt-suite"] ? resolveBenchStore({ suite: values["alt-suite"] }) : store;
      compare(values.base, values.alt, store, altStore);
      break;
    }
    case "aggregate":
      aggregate(values.run!, store);
      break;
    case "accuracy":
      await accuracy(values.run!, Number(values.fraction), store);
      break;
    default:
      console.log(
        "usage: bench import --suite name --input path | snapshot [--suite name --targets-file path --classify --force] | run [--budget N | --dry-run] [--fresh-turns] [--suite name --targets-file path --run name --baseline run --guessers a,b --targets x,y --trials 2 --route spec --answerer model --stratify n --max-turns N --no-reveal-category] | aggregate [--suite name --run name] | accuracy [--suite name --run name] | compare (--base run --alt run [--alt-suite name] | --paired --run name [--baseline run --arms a,b]) [--suite name] | adversarial ... | answerer ... | repeats [--run name --into name --arms a,b --repeats 3 --score | --play --budget N --concurrency N --route spec] | upload ...",
      );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}

