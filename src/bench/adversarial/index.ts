import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { ChatClient } from "../../engine/chat";
import { type JevClient, TypeSafeJev } from "../../engine/jev";
import type { Provider } from "../../engine/models";
import type { RouteTable } from "../../engine/router";
import { parseGuesserSpec } from "../../engine/scoring";
import { CATEGORIES, type Category } from "../../engine/types";
import type { Article } from "../../engine/wiki";
import { writeJson } from "../store";
import { BudgetTracker } from "./budget";
import { type BuildPoolResult, type PoolSource, buildPool } from "./pool";
import { type RunSearchResult, runSearch } from "./schrodinger";
import { type RunScreenResult, buildCandidatesReport, runScreen } from "./screen";
import {
  ADVERSARIAL_ROOT,
  type AdversarialCommand,
  type CandidatesReport,
  DEFAULT_ANSWERER,
  DEFAULT_CHUNK_SIZE,
  DEFAULT_SCREEN_CONCURRENCY,
  DEFAULT_SCREEN_TRIALS,
  DEFAULT_SEARCH_GUESSER,
  DEFAULT_SEED,
  DEFAULT_SORT_CONCURRENCY,
  DEFAULT_SORTER,
  DEFAULT_TRIES,
  DEFAULT_VERIFY_CONCURRENCY,
  DEFAULT_WANT,
  type SearchState,
  type VerifyState,
  adversarialPaths,
  defaultScreenGuessers,
  isCategory,
} from "./types";
import { type RunVerifyResult, runVerify } from "./verify";

export const ADVERSARIAL_USAGE =
  "usage: bench adversarial [all|pool|search|verify|screen] --budget N --run <name> --category <cat> [--guesser m --sorter m --answerer m --pool-size N --seed N --want 2 --tries 30 --screen-guessers a,b,c --screen-trials 1 --concurrency 4 --route spec --force]";

const COMMANDS = new Set<AdversarialCommand>(["all", "pool", "search", "verify", "screen"]);

export interface AdversarialArgs {
  command: AdversarialCommand;
  run: string;
  category?: Category;
  budget: number;
  guesser: string;
  sorter: string;
  answerer: string;
  poolSize?: number;
  seed: number;
  chunkSize: number;
  want: number;
  tries: number;
  screenGuessers?: string[];
  screenTrials: number;
  concurrency?: number;
  route?: string;
  force: boolean;
}

function parsePositiveInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`--${name} must be a positive integer (got ${raw})`);
  return n;
}

export function parseAdversarialArgs(argv: string[]): AdversarialArgs {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      run: { type: "string", default: "main" },
      category: { type: "string" },
      budget: { type: "string" },
      guesser: { type: "string", default: DEFAULT_SEARCH_GUESSER },
      sorter: { type: "string", default: DEFAULT_SORTER },
      answerer: { type: "string", default: DEFAULT_ANSWERER },
      "pool-size": { type: "string" },
      seed: { type: "string", default: String(DEFAULT_SEED) },
      "chunk-size": { type: "string", default: String(DEFAULT_CHUNK_SIZE) },
      want: { type: "string", default: String(DEFAULT_WANT) },
      tries: { type: "string", default: String(DEFAULT_TRIES) },
      "screen-guessers": { type: "string" },
      "screen-trials": { type: "string", default: String(DEFAULT_SCREEN_TRIALS) },
      concurrency: { type: "string" },
      route: { type: "string" },
      force: { type: "boolean", default: false },
    },
  });

  if (positionals.length > 1) {
    throw new Error(`unexpected positional arguments: ${positionals.slice(1).join(" ")}\n${ADVERSARIAL_USAGE}`);
  }
  const rawCmd = (positionals[0] ?? "all") as AdversarialCommand;
  if (!COMMANDS.has(rawCmd)) {
    throw new Error(`unknown adversarial phase "${rawCmd}" (expected all, pool, search, verify, or screen)\n${ADVERSARIAL_USAGE}`);
  }

  if (!values.budget) {
    throw new Error(`--budget is required\n${ADVERSARIAL_USAGE}`);
  }
  const budget = Number(values.budget);
  if (!Number.isFinite(budget) || budget <= 0) {
    throw new Error(`--budget must be a positive number (got ${values.budget})`);
  }

  let category: Category | undefined;
  if (values.category !== undefined) {
    if (!isCategory(values.category)) {
      throw new Error(`unknown category "${values.category}" (expected one of: ${CATEGORIES.join(", ")})`);
    }
    category = values.category;
  }

  const screenGuessers = values["screen-guessers"]
    ? values["screen-guessers"]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  const seed = Number(values.seed);
  if (!Number.isFinite(seed)) throw new Error(`--seed must be a number (got ${values.seed})`);

  return {
    command: rawCmd,
    run: values.run!,
    category,
    budget,
    guesser: values.guesser!,
    sorter: values.sorter!,
    answerer: values.answerer!,
    poolSize: parsePositiveInt(values["pool-size"], "pool-size"),
    seed,
    chunkSize: parsePositiveInt(values["chunk-size"], "chunk-size") ?? DEFAULT_CHUNK_SIZE,
    want: parsePositiveInt(values.want, "want") ?? DEFAULT_WANT,
    tries: parsePositiveInt(values.tries, "tries") ?? DEFAULT_TRIES,
    screenGuessers,
    screenTrials: parsePositiveInt(values["screen-trials"], "screen-trials") ?? DEFAULT_SCREEN_TRIALS,
    concurrency: parsePositiveInt(values.concurrency, "concurrency"),
    route: values.route,
    force: Boolean(values.force),
  };
}

export type CreateBenchChatFn = (opts: {
  models: string[];
  route?: string;
  env?: Record<string, string | undefined>;
  factories?: Partial<Record<Provider, (apiKey: string) => ChatClient>>;
}) => { chat: ChatClient; routes: RouteTable; providers: Provider[]; summary: string };

export interface AdversarialDeps {
  createBenchChat: CreateBenchChatFn;
  env?: Record<string, string | undefined>;
  factories?: Partial<Record<Provider, (apiKey: string) => ChatClient>>;
  chat?: ChatClient;
  jev?: JevClient;
  rootDir?: string;
  sources?: readonly PoolSource[];
  fetchFn?: typeof fetch;
  fetchArticleFn?: (title: string) => Promise<Article>;
  fetchRedirectsFn?: (title: string) => Promise<string[]>;
  resolveTitleFn?: (title: string) => Promise<string>;
  log?: (msg: string) => void;
}

export interface AdversarialOutcome {
  command: AdversarialCommand;
  run: string;
  spent: number;
  stoppedForBudget: boolean;
  pool?: BuildPoolResult;
  search?: RunSearchResult;
  verify?: RunVerifyResult;
  screen?: RunScreenResult;
  report?: CandidatesReport;
}

function readSearchState(path: string, run: string): SearchState {
  if (!existsSync(path)) {
    throw new Error(`no search state for run "${run}" at ${path} — run "bench adversarial search" first`);
  }
  return JSON.parse(readFileSync(path, "utf8")) as SearchState;
}

function readVerifyState(path: string, run: string): VerifyState {
  if (!existsSync(path)) {
    throw new Error(`no verify state for run "${run}" at ${path} — run "bench adversarial verify" first`);
  }
  return JSON.parse(readFileSync(path, "utf8")) as VerifyState;
}

export async function runAdversarial(args: AdversarialArgs, deps: AdversarialDeps): Promise<AdversarialOutcome> {
  const log = deps.log ?? console.log;
  const envMap = deps.env ?? process.env;
  const rootDir = deps.rootDir ?? ADVERSARIAL_ROOT;
  const p = adversarialPaths(rootDir);
  const budget = new BudgetTracker(args.budget);

  // Resolve search metadata if resuming verify/screen or existing search.
  const existingSearch = existsSync(p.searchState(args.run))
    ? (JSON.parse(readFileSync(p.searchState(args.run), "utf8")) as SearchState)
    : undefined;

  const category = args.category ?? existingSearch?.category;
  if ((args.command === "pool" || args.command === "search" || args.command === "all") && !category) {
    throw new Error(`--category is required for "${args.command}" (one of: ${CATEGORIES.join(", ")})`);
  }

  const searchGuesser = existingSearch?.guesser ?? args.guesser;
  const sorterModel = existingSearch?.sorter ?? args.sorter;
  const screenGuessers = args.screenGuessers?.length
    ? args.screenGuessers
    : defaultScreenGuessers(searchGuesser);

  // Determine exact active models & Jev requirement up front so missing keys fail fast.
  const activeModels: string[] = [];
  if (args.command === "pool" || args.command === "search" || args.command === "all") {
    activeModels.push(sorterModel);
  }
  if (args.command === "search" || args.command === "all") {
    activeModels.push(searchGuesser);
  }
  if (args.command === "verify" || args.command === "screen" || args.command === "all") {
    activeModels.push(args.answerer);
  }
  if (args.command === "screen" || args.command === "all") {
    activeModels.push(...screenGuessers);
  }

  let chat: ChatClient;
  if (deps.chat) {
    chat = deps.chat;
  } else {
    const created = deps.createBenchChat({
      models: activeModels.map((m) => parseGuesserSpec(m).model),
      route: args.route,
      env: envMap,
      factories: deps.factories,
    });
    chat = created.chat;
    log(`routes: ${created.summary}`);
  }

  const needsJev = args.command === "screen" || args.command === "all";
  let jev: JevClient | undefined = deps.jev;
  if (needsJev && !jev) {
    const jevKey = envMap.JEV_API_KEY;
    if (!jevKey) throw new Error("JEV_API_KEY is not set (required for screening guesses)");
    jev = new TypeSafeJev(jevKey);
  }

  const outcome: AdversarialOutcome = {
    command: args.command,
    run: args.run,
    spent: 0,
    stoppedForBudget: false,
  };

  // 1. Pool
  if (args.command === "pool" || args.command === "search" || args.command === "all") {
    const skipPool = args.command !== "pool" && existingSearch !== undefined;
    if (!skipPool) {
      const poolRes = await buildPool({
        category: category!,
        sorterModel,
        chat,
        budget,
        rootDir,
        force: args.command === "pool" ? args.force : false,
        chunkSize: args.chunkSize,
        concurrency: args.concurrency ?? DEFAULT_SORT_CONCURRENCY,
        sources: deps.sources,
        fetchFn: deps.fetchFn,
        log,
      });
      outcome.pool = poolRes;
      if (poolRes.stoppedForBudget || !poolRes.complete) {
        outcome.spent = budget.totalSpent();
        outcome.stoppedForBudget = poolRes.stoppedForBudget;
        return outcome;
      }
    }
  }

  if (args.command === "pool") {
    outcome.spent = budget.totalSpent();
    return outcome;
  }

  // 2. Search
  let searchState: SearchState;
  if (args.command === "search" || args.command === "all") {
    const searchRes = await runSearch({
      run: args.run,
      category: category!,
      guesserModel: searchGuesser,
      sorterModel,
      pool: outcome.pool?.titles ?? [],
      poolCost: outcome.pool?.cost ?? 0,
      chat,
      budget,
      rootDir,
      seed: args.seed,
      poolSize: args.poolSize,
      chunkSize: args.chunkSize,
      concurrency: args.concurrency ?? DEFAULT_SORT_CONCURRENCY,
      resolveTitleFn: deps.resolveTitleFn,
      log,
    });
    outcome.search = searchRes;
    searchState = searchRes.state;
    if (searchRes.stoppedForBudget || searchState.status !== "done") {
      outcome.spent = budget.totalSpent();
      outcome.stoppedForBudget = searchRes.stoppedForBudget;
      return outcome;
    }
  } else {
    searchState = readSearchState(p.searchState(args.run), args.run);
    if (searchState.status !== "done") {
      throw new Error(`search for run "${args.run}" is not complete yet — resume "bench adversarial search --run ${args.run}" first`);
    }
  }

  if (args.command === "search") {
    outcome.spent = budget.totalSpent();
    return outcome;
  }

  // 3. Verify
  let verifyState: VerifyState;
  if (args.command === "verify" || args.command === "all") {
    const verifyRes = await runVerify({
      run: args.run,
      search: searchState,
      answererModel: args.answerer,
      want: args.want,
      tries: args.tries,
      concurrency: args.concurrency ?? DEFAULT_VERIFY_CONCURRENCY,
      chat,
      budget,
      rootDir,
      fetchArticleFn: deps.fetchArticleFn,
      log,
    });
    outcome.verify = verifyRes;
    verifyState = verifyRes.state;

    // Write/refresh candidates.json after verify, preserving any existing screen progress on resume.
    const prevCandidates = existsSync(p.candidates(args.run))
      ? (JSON.parse(readFileSync(p.candidates(args.run), "utf8")) as Partial<CandidatesReport>)
      : undefined;
    const prevScreenBySlug = new Map(
      (prevCandidates?.candidates ?? []).map((c) => [
        verifyState.results.find((v) => v.title === c.title)?.slug ?? "",
        c.screen.results,
      ]),
    );
    prevScreenBySlug.delete("");
    const report = buildCandidatesReport({
      run: args.run,
      search: searchState,
      verify: verifyState,
      screenGuessers,
      screenResultsBySlug: prevScreenBySlug,
      screenCost: prevCandidates?.cost?.screen ?? 0,
      answererModel: args.answerer,
    });
    writeJson(p.candidates(args.run), report);
    outcome.report = report;

    if (verifyRes.stoppedForBudget) {
      outcome.spent = budget.totalSpent();
      outcome.stoppedForBudget = true;
      return outcome;
    }
  } else {
    verifyState = readVerifyState(p.verifyState(args.run), args.run);
  }

  if (args.command === "verify") {
    outcome.spent = budget.totalSpent();
    return outcome;
  }

  // 4. Screen
  const screenRes = await runScreen({
    run: args.run,
    search: searchState,
    verify: verifyState,
    screenGuessers,
    screenTrials: args.screenTrials,
    answererModel: args.answerer,
    concurrency: args.concurrency ?? DEFAULT_SCREEN_CONCURRENCY,
    chat,
    jev: jev!,
    budget,
    rootDir,
    fetchArticleFn: deps.fetchArticleFn,
    fetchRedirectsFn: deps.fetchRedirectsFn,
    log,
  });
  outcome.screen = screenRes;
  outcome.report = screenRes.report;
  outcome.stoppedForBudget = screenRes.stoppedForBudget;
  outcome.spent = budget.totalSpent();
  log(
    `\nspent $${outcome.spent.toFixed(3)} in this run (total across phases $${screenRes.report.cost.total.toFixed(3)}) -> ${screenRes.candidatesPath}`,
  );
  return outcome;
}

export * from "./budget";
export * from "./pool";
export * from "./schrodinger";
export * from "./screen";
export * from "./sorter";
export * from "./types";
export * from "./verify";
