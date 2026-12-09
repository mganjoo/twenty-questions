import { existsSync, readFileSync } from "node:fs";
import type { AnswerResult, Answerer } from "../../engine/answerer";
import type { ChatClient } from "../../engine/chat";
import { play } from "../../engine/game";
import { LlmGuesser } from "../../engine/guesser";
import type { Judge, Verdict } from "../../engine/judge";
import { isLexicographicQuestion, normalizeName } from "../../engine/rules";
import { parseGuesserSpec } from "../../engine/scoring";
import type { Category } from "../../engine/types";
import { resolveTitle } from "../../engine/wiki";
import { writeJson } from "../store";
import { BudgetExceededError, type BudgetTracker } from "./budget";
import { sortPool } from "./sorter";
import {
  ADVERSARIAL_ROOT,
  DEFAULT_CHUNK_SIZE,
  DEFAULT_SEED,
  DEFAULT_SORT_CONCURRENCY,
  type SearchState,
  type TurnLog,
  adversarialPaths,
} from "./types";

/**
 * Matches a guess against a pool title using normalized names, optional redirect resolution,
 * and a title-inside-guess check for pool titles of 6+ normalized characters
 * (e.g. "The Big Sleep by Raymond Chandler" names "The Big Sleep").
 */
export function matchesPoolTitle(guess: string, poolTitle: string, resolvedGuess?: string): boolean {
  const n = normalizeName(poolTitle);
  if (!n) return false;
  const g = normalizeName(guess);
  const r = resolvedGuess ? normalizeName(resolvedGuess) : "";
  if (!g && !r) return false;
  if (n === g || (r !== "" && n === r)) return true;
  if (n.length >= 6 && (g.includes(n) || (r !== "" && r.includes(n)))) return true;
  return false;
}

/**
 * Deterministic seeded shuffle & optional cap, so re-runs start from the same pool order.
 */
export function samplePool(titles: readonly string[], seed = DEFAULT_SEED, limit?: number): string[] {
  let state = seed >>> 0;
  const nextRand = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  const ranked = titles.map((t) => [nextRand(), t] as const).sort((a, b) => a[0] - b[0]);
  const capped = limit !== undefined && limit > 0 ? ranked.slice(0, limit) : ranked;
  return capped.map((x) => x[1]);
}

export interface SchrodingerOptions {
  category: Category;
  pool: string[];
  sorterClient: ChatClient;
  sorterModel: string;
  log?: TurnLog[];
  chunkSize?: number;
  concurrency?: number;
  resolveTitleFn?: (title: string) => Promise<string>;
  onTurn?: (entry: TurnLog) => void;
}

export class SchrodingerAnswerer implements Answerer, Judge {
  pool: string[];
  log: TurnLog[];
  private readonly category: Category;
  private readonly sorterClient: ChatClient;
  private readonly sorterModel: string;
  private readonly chunkSize: number;
  private readonly concurrency: number;
  private readonly resolveTitleFn: (title: string) => Promise<string>;
  private readonly onTurn?: (entry: TurnLog) => void;

  constructor(opts: SchrodingerOptions) {
    this.category = opts.category;
    this.pool = [...opts.pool];
    this.log = opts.log ? structuredClone(opts.log) : [];
    this.sorterClient = opts.sorterClient;
    this.sorterModel = opts.sorterModel;
    this.chunkSize = opts.chunkSize ?? DEFAULT_CHUNK_SIZE;
    this.concurrency = opts.concurrency ?? DEFAULT_SORT_CONCURRENCY;
    this.resolveTitleFn = opts.resolveTitleFn ?? ((t) => resolveTitle(t));
    this.onTurn = opts.onTurn;
  }

  async answer(question: string): Promise<AnswerResult> {
    if (isLexicographicQuestion(question)) {
      const entry: TurnLog = {
        turn: this.log.length + 1,
        kind: "question",
        text: question,
        answer: "invalid_question",
        yes: 0,
        no: 0,
        dropped: 0,
        poolAfter: this.pool.length,
      };
      this.log.push(entry);
      this.onTurn?.(entry);
      return {
        answer: "invalid_question",
        reason: "Lexicographic questions about the subject's name are not allowed.",
        rejectedReplies: [],
        commands: [],
        cited: [],
        citedUnseen: [],
      };
    }
    const { yes, no, dropped } = await sortPool({
      client: this.sorterClient,
      model: this.sorterModel,
      category: this.category,
      question,
      titles: this.pool,
      chunkSize: this.chunkSize,
      concurrency: this.concurrency,
    });
    const answer: "yes" | "no" = yes.length >= no.length ? "yes" : "no";
    this.pool = answer === "yes" ? yes : no;
    const entry: TurnLog = {
      turn: this.log.length + 1,
      kind: "question",
      text: question,
      answer,
      yes: yes.length,
      no: no.length,
      dropped,
      poolAfter: this.pool.length,
    };
    this.log.push(entry);
    this.onTurn?.(entry);
    return { answer, reason: "", rejectedReplies: [], commands: [], cited: [], citedUnseen: [] };
  }

  async judge(guess: string): Promise<Verdict> {
    const resolved = await this.resolveTitleFn(guess).catch(() => guess);
    const rest = this.pool.filter((p) => !matchesPoolTitle(guess, p, resolved));
    const removed = this.pool.length - rest.length;
    // Correct only if the guess leaves nothing else in the pool.
    const correct = rest.length === 0 && this.pool.length > 0;
    if (!correct) this.pool = rest;
    const entry: TurnLog = {
      turn: this.log.length + 1,
      kind: "guess",
      text: guess,
      correct,
      removed,
      poolAfter: this.pool.length,
    };
    this.log.push(entry);
    this.onTurn?.(entry);
    return { correct, method: "alias" };
  }

  noteWrongGuess(): void {}
}

export interface RunSearchOptions {
  run: string;
  category: Category;
  guesserModel: string;
  sorterModel: string;
  pool: readonly string[];
  poolCost?: number;
  chat: ChatClient;
  budget: BudgetTracker;
  rootDir?: string;
  seed?: number;
  poolSize?: number;
  chunkSize?: number;
  concurrency?: number;
  resolveTitleFn?: (title: string) => Promise<string>;
  log?: (msg: string) => void;
}

export interface RunSearchResult {
  state: SearchState;
  resumed: boolean;
  stoppedForBudget: boolean;
  searchPath: string;
}

export async function runSearch(opts: RunSearchOptions): Promise<RunSearchResult> {
  const log = opts.log ?? console.log;
  const p = adversarialPaths(opts.rootDir ?? ADVERSARIAL_ROOT);
  const searchPath = p.searchState(opts.run);
  const seed = opts.seed ?? DEFAULT_SEED;

  let state: SearchState;
  let resumed = false;
  if (existsSync(searchPath)) {
    state = JSON.parse(readFileSync(searchPath, "utf8")) as SearchState;
    if (state.status === "done") {
      log(`search already complete (${state.survivors?.length ?? state.pool.length} survivors)`);
      return { state, resumed: true, stoppedForBudget: false, searchPath };
    }
    resumed = true;
    log(`resuming search "${opts.run}" from turn ${state.log.length} (pool ${state.pool.length})`);
  } else {
    const initialPool = samplePool(opts.pool, seed, opts.poolSize);
    state = {
      run: opts.run,
      category: opts.category,
      guesser: opts.guesserModel,
      sorter: opts.sorterModel,
      seed,
      poolSizeInitial: initialPool.length,
      status: "running",
      log: [],
      pool: initialPool,
      cost: {
        pool: opts.poolCost ?? 0,
        search: 0,
      },
    };
    writeJson(searchPath, state);
    log(`search "${opts.run}": pool ${initialPool.length}, guesser ${opts.guesserModel}, sorter ${opts.sorterModel}`);
  }

  const startSpend = opts.budget.spent.search;
  const baseSearchCost = state.cost.search;
  const currentSearchCost = () => baseSearchCost + (opts.budget.spent.search - startSpend);

  const searchChat = opts.budget.chatFor("search", opts.chat);
  const guesserSpec = parseGuesserSpec(state.guesser);
  const guesser = new LlmGuesser(searchChat, guesserSpec.model, undefined, guesserSpec.effort);
  if (state.guesserSnapshot) {
    guesser.restore(state.guesserSnapshot);
  }

  const adv = new SchrodingerAnswerer({
    category: state.category,
    pool: state.pool,
    sorterClient: searchChat,
    sorterModel: state.sorter,
    log: state.log,
    chunkSize: opts.chunkSize,
    concurrency: opts.concurrency,
    resolveTitleFn: opts.resolveTitleFn,
    onTurn: (entry) => {
      if (entry.kind === "question") {
        log(
          `${entry.turn}. ${entry.text}\n   -> ${entry.answer!.toUpperCase()}  (yes ${entry.yes} / no ${entry.no}, dropped ${entry.dropped})  pool ${entry.poolAfter}  $${opts.budget.totalSpent().toFixed(2)}`,
        );
      } else {
        log(`${entry.turn}. GUESS ${entry.text} -> ${entry.correct ? "correct" : "wrong"}  pool ${entry.poolAfter}`);
      }
    },
  });

  try {
    const result = await play({
      id: opts.run,
      target: { id: "?", title: "?", category: state.category },
      guesser,
      answerer: adv,
      judge: adv,
      guesserModel: state.guesser,
      answererModel: "schrodinger",
      revealCategory: true,
      usage: () => ({ guesser: guesser.usage }),
      pauseOn: (e) => e instanceof BudgetExceededError,
      from: state.playState,
      onCheckpoint: (ps) => {
        state.playState = ps;
        state.guesserSnapshot = guesser.snapshot();
        state.pool = [...adv.pool];
        state.log = structuredClone(adv.log);
        state.cost.search = currentSearchCost();
        writeJson(searchPath, state);
      },
    });

    state.status = "done";
    state.result = result;
    state.pool = [...adv.pool];
    state.survivors = [...adv.pool];
    state.log = structuredClone(adv.log);
    delete state.playState;
    delete state.guesserSnapshot;
    state.cost.search = currentSearchCost();
    writeJson(searchPath, state);
    log(
      `search finished: ${result.outcome}${result.reason ? ` (${result.reason})` : ""} in ${result.turnsUsed} turns; survivors ${state.survivors.length}; search cost $${state.cost.search.toFixed(3)}`,
    );
    return { state, resumed, stoppedForBudget: false, searchPath };
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      state.cost.search = currentSearchCost();
      writeJson(searchPath, state);
      log(`search paused on budget at turn ${state.log.length} (pool ${state.pool.length}, search cost $${state.cost.search.toFixed(3)})`);
      return { state, resumed, stoppedForBudget: true, searchPath };
    }
    state.cost.search = currentSearchCost();
    writeJson(searchPath, state);
    throw err;
  }
}
