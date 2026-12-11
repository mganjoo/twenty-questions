import type { Message } from "../../../src/engine/openrouter";
import { ANSWER_TEXT, CORRECTION, MALFORMED_CALL, NUDGE } from "../../../src/engine/rules";
import { formatGuesserKey } from "../../../src/engine/scoring";
import type { GameResult, QuestionEvent } from "../../../src/engine/types";
import type {
  BenchGameRow,
  BenchGamesResponse,
  BenchGuesserSummary,
  BenchRunSummary,
  BenchTargetSummary,
  DebugAnswerTurn,
  DebugGame,
  GameListing,
  LiveGameListing,
  LiveGameStatus,
  SiteGameSort,
  SiteGamesQuery,
  SiteGamesResponse,
  SortDir,
  ThingListing,
} from "../../../src/server/archive";
import type { FeedbackRow } from "../../../src/server/feedback";

export type {
  BenchGameRow,
  BenchGamesResponse,
  BenchGuesserSummary,
  BenchRunSummary,
  BenchTargetSummary,
  DebugAnswerTurn,
  DebugGame,
  FeedbackRow,
  GameListing,
  LiveGameListing,
  LiveGameStatus,
  SiteGameSort,
  SiteGamesQuery,
  SiteGamesResponse,
  SortDir,
  ThingListing,
};

export type Load<T> =
  | { kind: "loading" }
  | { kind: "restricted"; reload?: boolean }
  | { kind: "error"; status: number }
  | { kind: "ok"; data: T };

export async function load<T>(path: string, fetchFn: typeof fetch = fetch): Promise<Load<T>> {
  let r: Response;
  try {
    // Don't follow a Cloudflare Access login redirect inside fetch (which fails CORS); surface it cleanly instead.
    r = await fetchFn(path, { redirect: "manual" });
  } catch {
    return { kind: "error", status: 0 };
  }
  if (r.type === "opaqueredirect") return { kind: "restricted", reload: true };
  // Always read the body, so the response is done with.
  const body = (await r.json().catch(() => null)) as unknown;
  if (r.status === 401 || r.status === 403) return { kind: "restricted" };
  if (!r.ok || body === null) return { kind: "error", status: r.status };
  return { kind: "ok", data: body as T };
}

export interface Shaped {
  guesser: Message[];
  answerer: { system: string | null; turns: DebugAnswerTurn[] };
  // True when rebuilt from result events because no transcript was kept.
  rebuilt: boolean;
}

const call = (id: string, name: string, args: unknown): Message => ({
  role: "assistant",
  content: null,
  tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
});

const withReasoning = (m: Message, reasoning?: string): Message => (reasoning && m.role === "assistant" ? { ...m, reasoning } : m);

// Older games kept only their events. This rebuilds roughly what each model
// said from them: the order of commands and rejected replies inside a turn is lost.
export function fromEvents(result: Pick<GameResult, "events">): Shaped {
  const guesser: Message[] = [];
  const turns: DebugAnswerTurn[] = [];
  result.events.forEach((e, i) => {
    if (e.type === "nudge") {
      guesser.push({ role: "assistant", content: e.text }, { role: "user", content: NUDGE });
      return;
    }
    const id = `e${i}`;
    if (e.type === "guess") {
      guesser.push(withReasoning(call(id, "make_guess", { guess: e.guess }), e.guesserReasoning), {
        role: "tool",
        tool_call_id: id,
        content: e.correct ? "Correct." : "No, that's not it.",
      });
      return;
    }
    guesser.push(withReasoning(call(id, "ask_question", { question: e.question }), e.guesserReasoning), {
      role: "tool",
      tool_call_id: id,
      content: `${ANSWER_TEXT[e.answer]}.`,
    });
    const messages: Message[] = [{ role: "user", content: e.question }];
    e.commands.forEach((c, j) => {
      messages.push(call(`${id}c${j}`, "bash", { command: c.command }), { role: "tool", tool_call_id: `${id}c${j}`, content: c.output });
    });
    for (const r of e.rejectedReplies) messages.push({ role: "assistant", content: r }, { role: "user", content: CORRECTION });
    messages.push({ role: "assistant", content: `${ANSWER_TEXT[e.answer]}\n${e.reason}` });
    turns.push({ turn: e.turn, question: e.question, answer: e.answer, messages });
  });
  return { guesser, answerer: { system: null, turns }, rebuilt: true };
}

export function shape(g: DebugGame): Shaped {
  if (!g.transcript) return fromEvents(g.result);
  return { guesser: g.transcript.guesser, answerer: g.transcript.answerer, rebuilt: false };
}

// "Turn 7 · Is it a living person? → yes". A turn the game ended inside has no answer.
export function turnLabel(t: DebugAnswerTurn): string {
  const answer = t.answer ? ANSWER_TEXT[t.answer as keyof typeof ANSWER_TEXT] ?? t.answer : "no answer";
  return `${t.turn === null ? "Turn ?" : `Turn ${t.turn}`} · ${t.question} → ${answer.toLowerCase()}`;
}

// What the engine pushed back on: the reply it couldn't use and its own
// correction or nudge right after.
export type Mark = "rejected" | "correction" | "nudge";

export function marks(messages: Message[]): Array<Mark | null> {
  const out: Array<Mark | null> = messages.map(() => null);
  messages.forEach((m, i) => {
    const pushback = (m.role === "user" && (m.content === CORRECTION || m.content === NUDGE)) || (m.role === "tool" && m.content === MALFORMED_CALL);
    if (!pushback) return;
    out[i] = m.content === CORRECTION ? "correction" : "nudge";
    const prev = messages[i - 1];
    if (prev?.role === "assistant") out[i - 1] = "rejected";
  });
  return out;
}

// Pretty JSON when it parses, else the raw string.
export function prettyArgs(args: string): string {
  try {
    return JSON.stringify(JSON.parse(args), null, 2);
  } catch {
    return args;
  }
}

// A bash call's command, so it can show as a code block instead of JSON.
export function bashCommand(name: string, args: string): string | null {
  if (name !== "bash") return null;
  try {
    const c = (JSON.parse(args) as { command?: unknown }).command;
    return typeof c === "string" ? c : null;
  } catch {
    return null;
  }
}

export const preview = (s: string, n = 120) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

export const lineCount = (s: string) => (s ? s.split("\n").length : 0);

// Groups listed things by category, categories alphabetical, things in the API's order (most recent first).
export function byCategory(things: ThingListing[]): Array<[string, ThingListing[]]> {
  const m = new Map<string, ThingListing[]>();
  for (const t of things) m.set(t.category, [...(m.get(t.category) ?? []), t]);
  return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
}

// The game a search names exactly, if any.
export const exactMatch = (q: string, games: GameListing[]) => games.find((g) => g.id === q.trim()) ?? null;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isGameUuid = (q: string) => UUID_RE.test(q.trim());

// Games from /api/debug/live that are not yet archived in D1.
export const inProgress = (games: readonly LiveGameListing[]): LiveGameListing[] => games.filter((g) => g.status !== "archived");

export const SITE_SORTS = ["finished_at", "title", "guesser", "answerer", "outcome", "turns_used", "cost_usd"] as const satisfies readonly SiteGameSort[];

export const SITE_SORT_DEFAULT_DIR: Record<SiteGameSort, SortDir> = {
  finished_at: "desc",
  title: "asc",
  guesser: "asc",
  answerer: "asc",
  outcome: "asc",
  turns_used: "desc",
  cost_usd: "desc",
};

export const DEFAULT_SITE_SORT: SiteGameSort = "finished_at";
export const DEFAULT_SITE_DIR: SortDir = "desc";
export const SITE_PAGE_SIZE = 100;

export interface SiteQuery {
  q?: string;
  guesser?: string;
  outcome?: string;
  category?: string;
  sort?: SiteGameSort;
  dir?: SortDir;
}

export interface BenchFilters {
  guesser?: string;
  target?: string;
  outcome?: string;
  category?: string;
  tier?: string;
}

export type BenchGameSort = "target" | "guesser" | "outcome" | "turns" | "cost" | "time";

export const BENCH_SORTS = ["target", "guesser", "outcome", "turns", "cost", "time"] as const satisfies readonly BenchGameSort[];

export const BENCH_SORT_DEFAULT_DIR: Record<BenchGameSort, SortDir> = {
  target: "asc",
  guesser: "asc",
  outcome: "asc",
  turns: "desc",
  cost: "desc",
  time: "desc",
};

export interface BenchSort {
  sort?: BenchGameSort;
  dir?: SortDir;
}

export interface BenchQuery extends BenchFilters, BenchSort {
  season?: string;
  run?: string;
}

export type DebugRoute =
  | { view: "site"; query: SiteQuery }
  | { view: "reports" }
  | { view: "game"; id: string; query: SiteQuery }
  | { view: "bench"; query: BenchQuery }
  | { view: "benchGame"; season: string; run: string; id: string; query: BenchFilters & BenchSort };

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

const isSiteSort = (s: string | undefined): s is SiteGameSort => Boolean(s && (SITE_SORTS as readonly string[]).includes(s));
const isDir = (d: string | undefined): d is SortDir => d === "asc" || d === "desc";

export function parseSiteQuery(search: string): SiteQuery {
  const p = new URLSearchParams(search);
  const get = (k: string) => p.get(k)?.trim() || undefined;
  const rawSort = get("sort");
  const sort = isSiteSort(rawSort) ? rawSort : undefined;
  const rawDir = get("dir");
  const dir = (!rawSort || sort) && isDir(rawDir) ? rawDir : undefined;
  return {
    q: get("q"),
    guesser: get("guesser"),
    outcome: get("outcome"),
    category: get("category"),
    sort,
    dir,
  };
}

export function resolveSiteSort(q: Pick<SiteQuery, "sort" | "dir">): { sort: SiteGameSort; dir: SortDir } {
  const sort = q.sort ?? DEFAULT_SITE_SORT;
  const dir = q.dir ?? SITE_SORT_DEFAULT_DIR[sort];
  return { sort, dir };
}

export function nextSortDir(activeSort: string | undefined, activeDir: SortDir | undefined, colKey: string, defaultDir: SortDir): SortDir {
  if (activeSort === colKey) {
    return (activeDir ?? defaultDir) === "asc" ? "desc" : "asc";
  }
  return defaultDir;
}

export function siteQueryString(q: SiteQuery): string {
  const p = new URLSearchParams();
  for (const k of ["q", "guesser", "outcome", "category"] as const) {
    const v = q[k]?.trim();
    if (v) p.set(k, v);
  }
  const { sort, dir } = resolveSiteSort(q);
  if (sort !== DEFAULT_SITE_SORT || dir !== DEFAULT_SITE_DIR) {
    p.set("sort", sort);
    p.set("dir", dir);
  }
  const s = p.toString();
  return s ? `?${s}` : "";
}

export const siteHref = (q: SiteQuery = {}) => `/debug${siteQueryString(q)}`;

export const siteGameHref = (id: string, q: SiteQuery = {}) => `/debug/${encodeURIComponent(id)}${siteQueryString(q)}`;

export const hasSiteFilters = (q: SiteQuery) => Boolean(q.q || q.guesser || q.outcome || q.category);

export function siteGamesUrl(q: SiteQuery = {}, { limit = SITE_PAGE_SIZE, offset = 0 }: { limit?: number; offset?: number } = {}): string {
  const p = new URLSearchParams();
  for (const k of ["q", "guesser", "outcome", "category"] as const) {
    const v = q[k]?.trim();
    if (v) p.set(k, v);
  }
  const { sort, dir } = resolveSiteSort(q);
  p.set("sort", sort);
  p.set("dir", dir);
  p.set("limit", String(limit));
  p.set("offset", String(offset));
  return `/api/debug/games?${p.toString()}`;
}

export const loadSiteGames = (
  q: SiteQuery = {},
  opts?: { limit?: number; offset?: number },
  fetchFn: typeof fetch = fetch,
) => load<SiteGamesResponse>(siteGamesUrl(q, opts), fetchFn);

export function siteGuesserOptions(facetGuessers: readonly string[], activeGuesser?: string): string[] {
  const models = new Set(facetGuessers.filter((g) => g && g !== "human" && g !== "ai"));
  if (activeGuesser && activeGuesser !== "human" && activeGuesser !== "ai") {
    models.add(activeGuesser);
  }
  return [...models].sort((a, b) => a.localeCompare(b));
}

export function siteCategoryOptions(facetCategories: readonly string[], activeCategory?: string): string[] {
  const categories = new Set(facetCategories.filter(Boolean));
  if (activeCategory) categories.add(activeCategory);
  return [...categories].sort((a, b) => a.localeCompare(b));
}

const isBenchSort = (s: string | undefined): s is BenchGameSort => Boolean(s && (BENCH_SORTS as readonly string[]).includes(s));

export function parseBenchQuery(search: string): BenchQuery {
  const p = new URLSearchParams(search);
  const get = (k: string) => p.get(k)?.trim() || undefined;
  const rawSort = get("sort");
  const sort = isBenchSort(rawSort) ? rawSort : undefined;
  const rawDir = get("dir");
  const dir = sort && isDir(rawDir) ? rawDir : undefined;
  return {
    sort,
    dir,
    season: get("season"),
    run: get("run"),
    guesser: get("guesser"),
    target: get("target"),
    outcome: get("outcome"),
    category: get("category"),
    tier: get("tier"),
  };
}

export function parseDebugRoute(path: string): DebugRoute {
  const qIdx = path.indexOf("?");
  const pathname = (qIdx === -1 ? path : path.slice(0, qIdx)).replace(/^\/+/, "").replace(/\/+$/, "");
  const search = qIdx === -1 ? "" : path.slice(qIdx + 1);
  if (!pathname) return { view: "site", query: parseSiteQuery(search) };
  if (pathname === "reports") return { view: "reports" };
  if (pathname === "bench") {
    return { view: "bench", query: parseBenchQuery(search) };
  }
  if (pathname.startsWith("bench/")) {
    const parts = pathname.slice("bench/".length).split("/").filter(Boolean);
    const q = parseBenchQuery(search);
    if (parts.length === 3) {
      return {
        view: "benchGame",
        season: safeDecode(parts[0]!),
        run: safeDecode(parts[1]!),
        id: safeDecode(parts[2]!),
        query: {
          ...(q.guesser ? { guesser: q.guesser } : {}),
          ...(q.target ? { target: q.target } : {}),
          ...(q.outcome ? { outcome: q.outcome } : {}),
          ...(q.category ? { category: q.category } : {}),
          ...(q.tier ? { tier: q.tier } : {}),
          ...(q.sort ? { sort: q.sort } : {}),
          ...(q.dir ? { dir: q.dir } : {}),
        },
      };
    }
    return { view: "bench", query: q };
  }
  return { view: "game", id: safeDecode(pathname), query: parseSiteQuery(search) };
}

export function benchQueryString(q: BenchQuery): string {
  const p = new URLSearchParams();
  for (const k of ["season", "run", "guesser", "target", "outcome", "category", "tier"] as const) {
    const v = q[k]?.trim();
    if (v) p.set(k, v);
  }
  if (q.sort) {
    p.set("sort", q.sort);
    if (q.dir && q.dir !== BENCH_SORT_DEFAULT_DIR[q.sort]) p.set("dir", q.dir);
  }
  const s = p.toString();
  return s ? `?${s}` : "";
}

export const benchHref = (q: BenchQuery = {}) => `/debug/bench${benchQueryString(q)}`;

export const benchGameHref = (season: string, run: string, id: string, filters: BenchFilters & BenchSort = {}) =>
  `/debug/bench/${encodeURIComponent(season)}/${encodeURIComponent(run)}/${encodeURIComponent(id)}${benchQueryString(filters)}`;

export const hasBenchFilters = (f: BenchFilters) => Boolean(f.guesser || f.target || f.outcome || f.category || f.tier);

export const benchRunsUrl = () => "/api/debug/bench/runs";

export const benchGamesUrl = (season: string, run: string, f: BenchFilters = {}) =>
  `/api/debug/bench/games${benchQueryString({ season, run, ...f })}`;

export const benchGameUrl = (season: string, run: string, id: string) => {
  const p = new URLSearchParams({ season, run, id });
  return `/api/debug/bench/game?${p.toString()}`;
};

export const loadBenchRuns = (fetchFn: typeof fetch = fetch) => load<{ runs: BenchRunSummary[] }>(benchRunsUrl(), fetchFn);

export const loadBenchGames = (season: string, run: string, f: BenchFilters = {}, fetchFn: typeof fetch = fetch) =>
  load<BenchGamesResponse>(benchGamesUrl(season, run, f), fetchFn);

export const loadBenchGame = (season: string, run: string, id: string, fetchFn: typeof fetch = fetch) =>
  load<GameResult>(benchGameUrl(season, run, id), fetchFn);

export const benchRowGuesserKey = (r: Pick<BenchGameRow, "guesser" | "guesser_effort">) =>
  r.guesser_effort ? `${r.guesser}@${r.guesser_effort}` : r.guesser;

export const benchResultGuesserKey = (g: Pick<GameResult, "guesser" | "guesserEffort">) =>
  formatGuesserKey(g.guesser, g.guesserEffort);

export const benchRowCost = (r: Pick<BenchGameRow, "guesser_cost_usd" | "answerer_cost_usd" | "judge_cost_usd">) =>
  r.guesser_cost_usd + r.answerer_cost_usd + r.judge_cost_usd;

export function sortBenchGames(rows: readonly BenchGameRow[], sort?: BenchGameSort, dir?: SortDir): BenchGameRow[] {
  if (!sort) return [...rows];
  const d = dir ?? BENCH_SORT_DEFAULT_DIR[sort];
  const text = (a: string, b: string) => a.toLowerCase().localeCompare(b.toLowerCase());
  const key = (r: BenchGameRow): string | number => {
    switch (sort) {
      case "target":
        return r.target_title;
      case "guesser":
        return benchRowGuesserKey(r);
      case "outcome":
        return r.outcome;
      case "turns":
        return r.turns_used;
      case "cost":
        return benchRowCost(r);
      case "time":
        return r.duration_ms;
    }
  };
  return [...rows].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    const c = typeof ka === "number" && typeof kb === "number" ? ka - kb : text(String(ka), String(kb));
    if (c !== 0) return d === "asc" ? c : -c;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export const benchTargetMeta = (category: string, tier?: string | null) => [category, tier].filter(Boolean).join(", ");

export function resolveBenchRun(runs: readonly BenchRunSummary[], q: Pick<BenchQuery, "season" | "run">): BenchRunSummary | null {
  if (!runs.length) return null;
  if (q.season && q.run) {
    const match = runs.find((r) => r.season === q.season && r.run === q.run);
    if (match) return match;
  }
  return runs[0]!;
}

export interface BenchCitation {
  line: number;
  unseen: boolean;
}

// Deduplicated sorted line citations, marking lines the answerer cited without reading.
export function benchCitations(cited: readonly number[], citedUnseen: readonly number[]): BenchCitation[] {
  const unseen = new Set(citedUnseen);
  const lines = [...new Set([...cited, ...citedUnseen])].sort((a, b) => a - b);
  return lines.map((line) => ({ line, unseen: unseen.has(line) }));
}

export interface ReasonSegment {
  text: string;
  cite?: "seen" | "unseen";
}

const INLINE_CITE_RE = /\[L(\d+)(?:\s*[-–]\s*L?(\d+))?\]/g;

// Splits an answerer explanation into plain text and inline [L#] / [L#-L#] citation tokens.
export function splitReasonCitations(text: string, citedUnseen: readonly number[]): ReasonSegment[] {
  if (!text) return [];
  const unseen = new Set(citedUnseen);
  const out: ReasonSegment[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE_CITE_RE)) {
    const idx = m.index ?? 0;
    if (idx > last) out.push({ text: text.slice(last, idx) });
    const lo = Number(m[1]);
    const hi = Math.min(Number(m[2] ?? m[1]), lo + 200);
    let anyUnseen = false;
    for (let n = lo; n <= hi; n++) {
      if (unseen.has(n)) {
        anyUnseen = true;
        break;
      }
    }
    out.push({ text: m[0], cite: anyUnseen ? "unseen" : "seen" });
    last = idx + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

export function hasAnswererTrace(e: Pick<QuestionEvent, "commands" | "rejectedReplies" | "reason" | "note" | "cited" | "citedUnseen">): boolean {
  return Boolean(e.commands.length || e.rejectedReplies.length || e.reason || e.note || e.cited.length || e.citedUnseen.length);
}

export interface BenchFacets {
  guessers: string[];
  targets: Array<{ id: string; title: string; category: string; tier: string | null }>;
  categories: string[];
  tiers: string[];
}

const TIER_ORDER: Record<string, number> = { easy: 0, medium: 1, hard: 2 };

export function benchFacets(rows: readonly BenchGameRow[], active: BenchFilters = {}): BenchFacets {
  const guessers = new Set<string>();
  const targets = new Map<string, { id: string; title: string; category: string; tier: string | null }>();
  const categories = new Set<string>();
  const tiers = new Set<string>();

  for (const r of rows) {
    guessers.add(benchRowGuesserKey(r));
    if (!targets.has(r.target_id)) {
      targets.set(r.target_id, { id: r.target_id, title: r.target_title, category: r.target_category, tier: r.target_tier });
    }
    if (r.target_category) categories.add(r.target_category);
    if (r.target_tier) tiers.add(r.target_tier);
  }
  if (active.guesser) guessers.add(active.guesser);
  if (active.target && !targets.has(active.target)) {
    targets.set(active.target, { id: active.target, title: active.target, category: "", tier: null });
  }
  if (active.category) categories.add(active.category);
  if (active.tier) tiers.add(active.tier);

  return {
    guessers: [...guessers].sort((a, b) => a.localeCompare(b)),
    targets: [...targets.values()].sort((a, b) => a.title.localeCompare(b.title)),
    categories: [...categories].sort((a, b) => a.localeCompare(b)),
    tiers: [...tiers].sort((a, b) => (TIER_ORDER[a] ?? 99) - (TIER_ORDER[b] ?? 99) || a.localeCompare(b)),
  };
}
