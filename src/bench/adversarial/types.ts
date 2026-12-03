import { join } from "node:path";
import type { PlayState } from "../../engine/game";
import type { GuesserSnapshot } from "../../engine/guesser";
import type { Answer } from "../../engine/rules";
import { parseGuesserSpec } from "../../engine/scoring";
import { CATEGORIES, type Category, type GameResult } from "../../engine/types";
import { ANSWERER, GUESSERS, ROOT } from "../config";

export type Phase = "pool" | "search" | "verify" | "screen";
export type AdversarialCommand = Phase | "all";

export const DEFAULT_SORTER = "anthropic/claude-haiku-5.5";
export const DEFAULT_SEARCH_GUESSER = "anthropic/claude-opus-5.5";
export const DEFAULT_ANSWERER: string = ANSWERER;
export const DEFAULT_CHUNK_SIZE = 120;
export const DEFAULT_SORT_CONCURRENCY = 12;
export const DEFAULT_VERIFY_CONCURRENCY = 2;
export const DEFAULT_SCREEN_CONCURRENCY = 4;
export const DEFAULT_WANT = 2;
export const DEFAULT_TRIES = 30;
export const DEFAULT_SCREEN_COUNT = 3;
export const DEFAULT_SCREEN_TRIALS = 1;
export const DEFAULT_SEED = 20;

export const ADVERSARIAL_ROOT = join(ROOT, "private/adversarial");

export function isCategory(v: string): v is Category {
  return (CATEGORIES as readonly string[]).includes(v);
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

export function adversarialPaths(rootDir = ADVERSARIAL_ROOT) {
  return {
    poolsDir: join(rootDir, "pools"),
    rawPool: (category: Category) => join(rootDir, "pools", `${slugify(category)}.raw.json`),
    filteredPool: (category: Category) => join(rootDir, "pools", `${slugify(category)}.filtered.json`),
    runDir: (run: string) => join(rootDir, run),
    searchState: (run: string) => join(rootDir, run, "search.json"),
    verifyState: (run: string) => join(rootDir, run, "verify.json"),
    candidates: (run: string) => join(rootDir, run, "candidates.json"),
    articleMd: (run: string, slug: string) => join(rootDir, run, "articles", `${slug}.md`),
    articleMeta: (run: string, slug: string) => join(rootDir, run, "articles", `${slug}.meta.json`),
    screenDir: (run: string) => join(rootDir, run, "screen"),
    screenTranscript: (run: string, id: string) => join(rootDir, run, "screen", `${id}.json`),
  };
}

/**
 * Pick default screen guessers from GUESSERS that did NOT do the search.
 * Strips any `@effort` suffix and deduplicates bare model IDs so adversarial
 * screening never passes `@effort` as a raw model ID. Prefers one model per
 * vendor first so the screening panel spans model families, then fills any
 * remaining slots in GUESSERS order.
 */
export function defaultScreenGuessers(searchGuesser: string, count = DEFAULT_SCREEN_COUNT): string[] {
  const excluded = parseGuesserSpec(searchGuesser).model;
  const eligible: string[] = [];
  const seenModel = new Set<string>();
  for (const spec of GUESSERS) {
    const model = parseGuesserSpec(spec).model;
    if (model === excluded || seenModel.has(model)) continue;
    seenModel.add(model);
    eligible.push(model);
  }
  const picked: string[] = [];
  const seenVendor = new Set<string>();
  for (const g of eligible) {
    if (picked.length >= count) break;
    const vendor = g.split("/")[0] ?? g;
    if (!seenVendor.has(vendor)) {
      seenVendor.add(vendor);
      picked.push(g);
    }
  }
  for (const g of eligible) {
    if (picked.length >= count) break;
    if (!picked.includes(g)) picked.push(g);
  }
  return picked;
}

export interface PhaseCosts {
  pool: number;
  search: number;
  verify: number;
  screen: number;
  total: number;
}

export function sumPhaseCosts(c: Omit<PhaseCosts, "total">): PhaseCosts {
  return {
    pool: c.pool,
    search: c.search,
    verify: c.verify,
    screen: c.screen,
    total: c.pool + c.search + c.verify + c.screen,
  };
}

export interface RawPoolFile {
  category: Category;
  sources: string[];
  fetchedAt: string;
  titles: string[];
}

export interface FilteredPoolFile {
  category: Category;
  sorter: string;
  definition: string;
  complete: boolean;
  checked: string[];
  kept: string[];
  cost: number;
}

export interface TurnLog {
  turn: number;
  kind: "question" | "guess";
  text: string;
  answer?: "yes" | "no";
  yes?: number;
  no?: number;
  dropped?: number;
  correct?: boolean;
  removed?: number;
  poolAfter: number;
}

export interface SearchState {
  run: string;
  category: Category;
  guesser: string;
  sorter: string;
  seed: number;
  poolSizeInitial: number;
  status: "running" | "done";
  log: TurnLog[];
  pool: string[];
  survivors?: string[];
  result?: GameResult;
  playState?: PlayState;
  guesserSnapshot?: GuesserSnapshot;
  cost: {
    pool: number;
    search: number;
  };
}

export interface VerifyAnswerRecord {
  turn: number;
  question: string;
  wanted: "yes" | "no";
  said: Answer;
  reason: string;
}

export interface VerifyResult {
  asked: string;
  title: string;
  slug: string;
  revid?: number;
  pass: boolean;
  failedAt?: number;
  said?: Answer;
  wanted?: "yes" | "no";
  reason?: string;
  error?: string;
  answers: VerifyAnswerRecord[];
}

export interface VerifyState {
  answerer: string;
  want: number;
  tries: number;
  results: VerifyResult[];
  cost: number;
}

export interface ScreenGameSummary {
  id: string;
  guesser: string;
  trial: number;
  outcome: GameResult["outcome"];
  turnsUsed: number;
  cost: number;
  transcript: string;
}

export interface CandidateSummary {
  title: string;
  asked: string;
  category: Category;
  revid?: number;
  foundAgainst: string;
  survivorsLeft: number;
  verify: {
    pass: boolean;
    failedAt?: number;
    said?: Answer;
    wanted?: "yes" | "no";
    reason?: string;
    error?: string;
    answersCount: number;
  };
  screen: {
    wins: number;
    games: number;
    losses: number;
    forfeits: number;
    errors: number;
    results: ScreenGameSummary[];
  };
  cost: PhaseCosts;
}

export interface CandidatesReport {
  run: string;
  category: Category;
  searchGuesser: string;
  sorter: string;
  answerer: string;
  screenGuessers: string[];
  survivorsLeft: number;
  cost: PhaseCosts;
  candidates: CandidateSummary[];
}
