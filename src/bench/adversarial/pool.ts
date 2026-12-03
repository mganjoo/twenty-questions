import { existsSync, readFileSync } from "node:fs";
import type { ChatClient } from "../../engine/chat";
import { CATEGORY_DEFINITIONS } from "../../engine/judge";
import type { Category } from "../../engine/types";
import { writeJson } from "../store";
import { BudgetExceededError, type BudgetTracker, mapLimit } from "./budget";
import { chunkTitles, sortChunk } from "./sorter";
import {
  ADVERSARIAL_ROOT,
  DEFAULT_CHUNK_SIZE,
  DEFAULT_SORT_CONCURRENCY,
  type FilteredPoolFile,
  type RawPoolFile,
  adversarialPaths,
} from "./types";

const WIKI_API = "https://en.wikipedia.org/w/api.php";
const USER_AGENT = "twenty-questions-benchmark/0.1 (open-source research project)";

export type PoolSource =
  | { kind: "vital"; page: string }
  | { kind: "template"; template: string; limit: number };

export const POOL_SOURCES: Record<Category, readonly PoolSource[]> = {
  person: [{ kind: "vital", page: "Wikipedia:Vital articles/Level 4/People" }],
  animal: [{ kind: "vital", page: "Wikipedia:Vital articles/Level 5/Biology and health sciences/Animals" }],
  place: [
    { kind: "vital", page: "Wikipedia:Vital articles/Level 5/Geography/Cities" },
    { kind: "vital", page: "Wikipedia:Vital articles/Level 5/Geography/Physical" },
    { kind: "vital", page: "Wikipedia:Vital articles/Level 5/Geography/Regions and countries" },
  ],
  "creative work": [
    { kind: "vital", page: "Wikipedia:Vital articles/Level 5/Arts/Audiovisual arts" },
    { kind: "vital", page: "Wikipedia:Vital articles/Level 5/Arts/Narrative arts" },
  ],
  food: [
    { kind: "template", template: "Infobox food", limit: 2000 },
    { kind: "template", template: "Infobox beverage", limit: 1000 },
    { kind: "template", template: "Infobox drink", limit: 1000 },
  ],
  "fictional character": [{ kind: "template", template: "Infobox character", limit: 1500 }],
};

type Fetch = typeof fetch;

async function wikiJson(params: Record<string, string>, fetchFn: Fetch, attempts = 6): Promise<any> {
  const url = `${WIKI_API}?${new URLSearchParams({ format: "json", formatversion: "2", origin: "*", ...params })}`;
  for (let i = 0; ; i++) {
    const res = await fetchFn(url, { headers: { "User-Agent": USER_AGENT } });
    if (res.ok) return res.json();
    if ((res.status !== 429 && res.status < 500) || i + 1 >= attempts) {
      throw new Error(`wikipedia ${res.status} for ${url}`);
    }
    const wait = Number(res.headers.get("retry-after")) * 1000 || 2000 * 2 ** i;
    await new Promise((r) => setTimeout(r, Math.min(wait, 60_000)));
  }
}

const SKIP_TITLE = /^(?:List|Lists|Index|Outline|Glossary) of |\(disambiguation\)$/i;

function isCandidateTitle(title: string): boolean {
  const trimmed = title.trim();
  return trimmed.length > 0 && !SKIP_TITLE.test(trimmed);
}

export async function fetchVitalLinks(page: string, fetchFn: Fetch = fetch): Promise<string[]> {
  const titles: string[] = [];
  let cont: Record<string, string> = {};
  for (let i = 0; i < 100; i++) {
    const data = await wikiJson(
      {
        action: "query",
        redirects: "1",
        titles: page,
        prop: "links",
        plnamespace: "0",
        pllimit: "max",
        ...cont,
      },
      fetchFn,
    );
    const pages: any[] = data.query?.pages ?? [];
    for (const p of pages) {
      for (const link of p.links ?? []) {
        if (typeof link.title === "string" && isCandidateTitle(link.title)) {
          titles.push(link.title);
        }
      }
    }
    if (!data.continue?.plcontinue) break;
    cont = { plcontinue: String(data.continue.plcontinue) };
    if (data.continue.continue) cont.continue = String(data.continue.continue);
  }
  return titles;
}

export async function fetchTemplateSearch(template: string, limit: number, fetchFn: Fetch = fetch): Promise<string[]> {
  const titles: string[] = [];
  let offset = 0;
  while (titles.length < limit) {
    const batch = Math.min(500, limit - titles.length);
    const data = await wikiJson(
      {
        action: "query",
        list: "search",
        srsearch: `hastemplate:"${template}"`,
        srnamespace: "0",
        srsort: "incoming_links_desc",
        srlimit: String(batch),
        sroffset: String(offset),
      },
      fetchFn,
    );
    const hits: any[] = data.query?.search ?? [];
    if (hits.length === 0) break;
    for (const hit of hits) {
      if (typeof hit.title === "string" && isCandidateTitle(hit.title)) {
        titles.push(hit.title);
      }
    }
    if (data.continue?.sroffset === undefined) break;
    offset = Number(data.continue.sroffset);
  }
  return titles.slice(0, limit);
}

export function describeSource(source: PoolSource): string {
  return source.kind === "vital" ? `vital:${source.page}` : `template:${source.template}(${source.limit})`;
}

export async function fetchCategoryRawPool(
  category: Category,
  opts: { sources?: readonly PoolSource[]; fetchFn?: Fetch } = {},
): Promise<{ titles: string[]; sources: string[] }> {
  const sources = opts.sources ?? POOL_SOURCES[category];
  const fetchFn = opts.fetchFn ?? fetch;
  const seen = new Set<string>();
  const titles: string[] = [];
  for (const src of sources) {
    const batch =
      src.kind === "vital"
        ? await fetchVitalLinks(src.page, fetchFn)
        : await fetchTemplateSearch(src.template, src.limit, fetchFn);
    for (const t of batch) {
      if (!seen.has(t)) {
        seen.add(t);
        titles.push(t);
      }
    }
  }
  return { titles, sources: sources.map(describeSource) };
}

export interface BuildPoolOptions {
  category: Category;
  sorterModel: string;
  chat: ChatClient;
  budget: BudgetTracker;
  rootDir?: string;
  force?: boolean;
  chunkSize?: number;
  concurrency?: number;
  sources?: readonly PoolSource[];
  fetchFn?: Fetch;
  log?: (msg: string) => void;
}

export interface BuildPoolResult {
  rawCount: number;
  titles: string[];
  complete: boolean;
  stoppedForBudget: boolean;
  cached: boolean;
  cost: number;
  rawPath: string;
  filteredPath: string;
}

export async function buildPool(opts: BuildPoolOptions): Promise<BuildPoolResult> {
  const log = opts.log ?? console.log;
  const p = adversarialPaths(opts.rootDir ?? ADVERSARIAL_ROOT);
  const rawPath = p.rawPool(opts.category);
  const filteredPath = p.filteredPool(opts.category);
  const definition = CATEGORY_DEFINITIONS[opts.category];

  let raw: RawPoolFile;
  if (!opts.force && existsSync(rawPath)) {
    raw = JSON.parse(readFileSync(rawPath, "utf8")) as RawPoolFile;
  } else {
    log(`fetching raw pool for "${opts.category}" from Wikipedia...`);
    const fetched = await fetchCategoryRawPool(opts.category, { sources: opts.sources, fetchFn: opts.fetchFn });
    raw = {
      category: opts.category,
      sources: fetched.sources,
      fetchedAt: new Date().toISOString(),
      titles: fetched.titles,
    };
    writeJson(rawPath, raw);
    log(`fetched ${raw.titles.length} raw titles -> ${rawPath}`);
  }

  let state: FilteredPoolFile;
  if (!opts.force && existsSync(filteredPath)) {
    const existing = JSON.parse(readFileSync(filteredPath, "utf8")) as FilteredPoolFile;
    if (existing.complete && existing.category === opts.category && existing.definition === definition) {
      log(`using cached filtered pool (${existing.kept.length}/${raw.titles.length} titles)`);
      return {
        rawCount: raw.titles.length,
        titles: existing.kept,
        complete: true,
        stoppedForBudget: false,
        cached: true,
        cost: existing.cost,
        rawPath,
        filteredPath,
      };
    }
    state =
      existing.category === opts.category && existing.definition === definition
        ? existing
        : {
            category: opts.category,
            sorter: opts.sorterModel,
            definition,
            complete: false,
            checked: [],
            kept: [],
            cost: 0,
          };
  } else {
    state = {
      category: opts.category,
      sorter: opts.sorterModel,
      definition,
      complete: false,
      checked: [],
      kept: [],
      cost: 0,
    };
  }

  const checkedSet = new Set(state.checked);
  const keptSet = new Set(state.kept);
  const remaining = raw.titles.filter((t) => !checkedSet.has(t));

  if (remaining.length === 0) {
    state.complete = true;
    state.kept = raw.titles.filter((t) => keptSet.has(t));
    writeJson(filteredPath, state);
    return {
      rawCount: raw.titles.length,
      titles: state.kept,
      complete: true,
      stoppedForBudget: false,
      cached: false,
      cost: state.cost,
      rawPath,
      filteredPath,
    };
  }

  const startSpend = opts.budget.spent.pool;
  const baseCost = state.cost;
  const sorterChat = opts.budget.chatFor("pool", opts.chat);
  const question = `Does this title fit this definition? ${definition}`;
  const chunks = chunkTitles(remaining, opts.chunkSize ?? DEFAULT_CHUNK_SIZE);

  const persist = (complete: boolean) => {
    state.complete = complete;
    state.checked = raw.titles.filter((t) => checkedSet.has(t));
    state.kept = raw.titles.filter((t) => keptSet.has(t));
    state.cost = baseCost + (opts.budget.spent.pool - startSpend);
    writeJson(filteredPath, state);
  };

  let stoppedForBudget = false;
  try {
    await mapLimit(chunks, opts.concurrency ?? DEFAULT_SORT_CONCURRENCY, async (chunk) => {
      const m = await sortChunk({
        client: sorterChat,
        model: opts.sorterModel,
        category: opts.category,
        question,
        titles: chunk,
      });
      for (const t of chunk) {
        checkedSet.add(t);
        if (m.get(t) === true) keptSet.add(t);
      }
      persist(false);
    });
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      stoppedForBudget = true;
      persist(false);
      log(`pool filter paused on budget (${state.checked.length}/${raw.titles.length} checked, ${state.kept.length} kept, $${state.cost.toFixed(3)})`);
      return {
        rawCount: raw.titles.length,
        titles: state.kept,
        complete: false,
        stoppedForBudget: true,
        cached: false,
        cost: state.cost,
        rawPath,
        filteredPath,
      };
    }
    persist(false);
    throw err;
  }

  persist(true);
  log(`filtered pool: ${state.kept.length}/${raw.titles.length} kept ($${state.cost.toFixed(3)})`);
  return {
    rawCount: raw.titles.length,
    titles: state.kept,
    complete: true,
    stoppedForBudget: false,
    cached: false,
    cost: state.cost,
    rawPath,
    filteredPath,
  };
}
