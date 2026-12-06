import type { AccessVerifier } from "../auth/access";
import type { JevClient } from "../engine/jev";
import { classifyCategory, classifyMany } from "../engine/judge";
import { fetchArticle, fetchRedirects, resolveTitle } from "../engine/wiki";
import type {
  ArchivedGameSummary,
  BenchGamesFilter,
  BenchGamesResponse,
  BenchRunSummary,
  DebugGame,
  GameListing,
  GameStats,
  LiveGameListing,
  SiteStats,
  StumpedGame,
  ThingListing,
} from "../server/archive";
import { MAX_REPORT_CHARS, type FeedbackKind, type FeedbackRow, type ReportSource, reportSnapshot } from "../server/feedback";
import { pickRandomTargets, type HumanTarget } from "../server/humanPool";
import { hashPlayToken, randomPlayToken, type GameConfig, type GiveUpResult, type HumanTurnInput, type TurnErrorCode, type TurnResult } from "../server/runner";
import type { ComparedAi, GameMode, GameView } from "../server/events";
import { CATEGORIES, type Category, type GameResult, type SourceGameSummary } from "../engine/types";
import type { CapsStatus, ClaimGameOptions, RecentGame } from "./caps";

type Awaitable<T> = T | Promise<T>;

export interface CapsApi {
  status(visitor: string): Awaitable<CapsStatus>;
  claimGame(visitor: string, gameId?: string, opts?: ClaimGameOptions): Awaitable<{ ok: true } | { error: string }>;
  pickAnswererModel(): Awaitable<string | null>;
  pickAiModels(): Awaitable<{ guesser: string; answerer: string } | null>;
  useJudge(visitor: string): Awaitable<boolean>;
  useReport(visitor: string): Awaitable<boolean>;
  useStats?(visitor: string): Awaitable<boolean>;
  addCost?(dollars: number, model?: string): Awaitable<void>;
  recentGames?(): Awaitable<RecentGame[]>;
}

export type ResumeResult = "ok" | "not_paused" | "expired";

export interface GamesApi {
  start(config: GameConfig): Promise<void>;
  resume(id: string): Promise<ResumeResult>;
  events(id: string, req: Request): Promise<Response>;
  // A game still in its runner, or null if there's none.
  access(id: string, playToken?: string): Promise<{ mode?: GameMode; canPlay?: boolean } | null>;
  // A finished game from the archive.
  finished(id: string): Promise<GameResult | null>;
  // Interactive human-guesser endpoints.
  turn?(id: string, input: HumanTurnInput): Promise<TurnResult>;
  giveUp?(id: string, playToken?: string): Promise<GiveUpResult>;
  // Read-only live/paused/unarchived snapshot for Access-gated /api/debug/* only.
  debugSnapshot?(id: string): Promise<DebugGame | null>;
}

// Read-only views of archived games for the debug page.
export interface DebugApi {
  findGames(o: { q?: string; limit?: number; before?: string }): Promise<GameListing[]>;
  things(): Promise<ThingListing[]>;
  game(id: string): Promise<DebugGame | null>;
  feedback(game?: string): Promise<FeedbackRow[]>;
  archivedByIds?(ids: readonly string[]): Promise<Map<string, ArchivedGameSummary>>;
  benchRuns?(): Promise<BenchRunSummary[]>;
  benchGames?(f: BenchGamesFilter): Promise<BenchGamesResponse>;
  benchGame?(season: string, run: string, id: string): Promise<GameResult | null>;
}

// Viewers' reports on a game.
export interface FeedbackApi {
  // The game live, paused or finished; null if there's no such game.
  source(id: string): Promise<ReportSource | null>;
  add(r: { gameId: string; turn: number | null; kind: FeedbackKind; text: string; snapshot: unknown }): Promise<unknown>;
}

// The public /stats page: games played on the site, nothing about who played them.
export interface SiteStatsApi {
  stats(): Promise<SiteStats>;
  stumped(before?: string): Promise<{ games: StumpedGame[]; more: boolean }>;
}

// 1:1 links from finished human games to comparison AI games.
export interface GameLinksApi {
  linkedAiGame(sourceGameId: string): Promise<ComparedAi | null>;
  reserveLink(sourceGameId: string, aiGameId: string): Promise<string>;
  removeLink(sourceGameId: string, aiGameId: string): Promise<void>;
}

export interface RelayDeps {
  caps: CapsApi;
  games: GamesApi;
  jev: JevClient;
  links?: GameLinksApi;
  stats?: (title: string) => Promise<GameStats>;
  site?: SiteStatsApi;
  debug?: DebugApi;
  feedback?: FeedbackApi;
  // Cloudflare Access JWT verifier for /api/debug/*. Unset locks it to everyone (403).
  debugAccess?: AccessVerifier;
  fetch?: typeof fetch;
  // Injectable random target picker for tests; defaults to the curated server pool.
  pickTargets?: (category: Category, count: number) => HumanTarget[];
}

const json = (status: number, data: unknown, extraHeaders?: Record<string, string>) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...extraHeaders } });

const gameError = (status: number, error: string, message: string) => json(status, { error, message });

const CAPS_MESSAGES: Record<string, string> = {
  visitor_limit: "No free games left today.",
  daily_budget: "Free games are done for today.",
  busy: "Too many free games running right now. Try again in a minute.",
};

// Keep config + snapshots safely below Durable Object per-value storage limits.
const MAX_ARTICLE_CHARS = 400_000;
const MAX_HUMAN_TEXT = 300;
const HUMAN_COOKIE = "tq_human";
const HUMAN_POOL_TRIES = 3;

const isCategory = (c: unknown): c is Category => (CATEGORIES as readonly unknown[]).includes(c);

function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("Cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

const humanCookie = (id: string, token: string, secure: boolean) =>
  `${HUMAN_COOKIE}=${token}; Path=/api/games/${id}; Max-Age=86400; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GAME = /^\/api\/games\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(events|resume|turn|give-up)$/;
const GAME_PAGE = /^\/api\/games\/([^/]+)$/;

async function startHumanGame(req: Request, body: any, visitor: string, d: RelayDeps): Promise<Response> {
  const category = body.category;
  if (!isCategory(category)) return gameError(400, "bad_category", "Pick a category first.");

  const status = await d.caps.status(visitor);
  if (!status.humanAvailable) return gameError(429, "daily_budget", CAPS_MESSAGES.daily_budget!);
  if (status.humanGamesLeft <= 0) return gameError(429, "visitor_limit", CAPS_MESSAGES.visitor_limit!);

  const candidates = (d.pickTargets ?? pickRandomTargets)(category, HUMAN_POOL_TRIES);
  let picked: { title: string; revid: number; markdown: string; redirects: string[]; themes: string[] } | null = null;
  for (const candidate of candidates) {
    try {
      const article = await fetchArticle(candidate.title, d.fetch);
      if (article.markdown.length > MAX_ARTICLE_CHARS) continue;
      const redirects = await fetchRedirects(article.title, d.fetch).catch(() => []);
      picked = { title: article.title, revid: article.revid, markdown: article.markdown, redirects, themes: [...candidate.themes] };
      break;
    } catch {
      continue;
    }
  }
  if (!picked) return gameError(502, "wikipedia", "Couldn't pick a secret right now. Try again.");

  const id = crypto.randomUUID();
  const answerer = await d.caps.pickAnswererModel();
  if (!answerer) return gameError(429, "daily_budget", CAPS_MESSAGES.daily_budget!);
  // Human games enforce daily caps without holding an idle AI concurrency slot between turns.
  const claim = await d.caps.claimGame(visitor, id, {
    holdSlot: false,
    models: [answerer],
    recent: { mode: "human", category, guesser: "human", answerer },
  });
  if ("error" in claim) return gameError(429, claim.error, CAPS_MESSAGES[claim.error] ?? "No free games right now.");

  const playToken = randomPlayToken();
  const playTokenHash = await hashPlayToken(playToken);
  const config: GameConfig = {
    id,
    title: picked.title,
    revid: picked.revid,
    category,
    redirects: picked.redirects,
    article: picked.markdown,
    revealCategory: true,
    guesser: "human",
    answerer,
    answererAuto: true,
    mode: "human",
    themes: picked.themes,
    playTokenHash,
  };
  await d.games.start(config);
  const secure = new URL(req.url).protocol === "https:";
  return json(200, { id }, { "Cache-Control": "no-store", "Set-Cookie": humanCookie(id, playToken, secure) });
}

const isComparableHuman = (r: GameResult) =>
  r.guesser === "human" && (r.outcome === "won" || r.outcome === "lost" || (r.outcome === "forfeit" && r.reason === "gave up"));

async function startComparisonGame(body: any, visitor: string, d: RelayDeps): Promise<Response> {
  if (typeof body.fromGameId !== "string" || !UUID.test(body.fromGameId)) {
    return gameError(400, "bad_game_id", "Invalid game.");
  }
  const fromGameId = body.fromGameId;
  // Archive-only lookup: live human games are never readable via fromGameId.
  const source = await d.games.finished(fromGameId);
  if (!source) return gameError(404, "not_found", "Game not found.");
  if (!isComparableHuman(source)) return gameError(400, "not_comparable", "Can't compare that game.");

  const existing = d.links ? await d.links.linkedAiGame(fromGameId) : null;
  if (existing) return json(200, { id: existing.id });

  const status = await d.caps.status(visitor);
  if (!status.available) return gameError(429, "daily_budget", CAPS_MESSAGES.daily_budget!);
  if (status.gamesLeft <= 0) return gameError(429, "visitor_limit", CAPS_MESSAGES.visitor_limit!);
  const resolved = await d.caps.pickAiModels();
  if (!resolved) return gameError(429, "daily_budget", CAPS_MESSAGES.daily_budget!);
  const { guesser, answerer } = resolved;

  let article;
  try {
    article = await fetchArticle(source.target.title, d.fetch);
  } catch (e) {
    if (/^no Wikipedia article/.test((e as Error).message)) return gameError(404, "no_article", "Wikipedia has no article by that name.");
    return gameError(502, "wikipedia", "Couldn't reach Wikipedia. Try again.");
  }
  if (article.markdown.length > MAX_ARTICLE_CHARS) return gameError(422, "unsupported", "That article is too long to play.");
  const redirects = await fetchRedirects(article.title, d.fetch).catch(() => []);

  const id = crypto.randomUUID();
  if (d.links) {
    const winnerId = await d.links.reserveLink(fromGameId, id);
    if (winnerId !== id) return json(200, { id: winnerId });
  }

  let claim;
  try {
    claim = await d.caps.claimGame(visitor, id, {
      models: [guesser, answerer],
      recent: { mode: "ai", category: source.target.category, guesser, answerer },
    });
  } catch (e) {
    await d.links?.removeLink(fromGameId, id).catch(() => {});
    throw e;
  }
  if ("error" in claim) {
    await d.links?.removeLink(fromGameId, id).catch(() => {});
    return gameError(429, claim.error, CAPS_MESSAGES[claim.error] ?? "No free games right now.");
  }

  const sourceGame: SourceGameSummary = {
    id: source.id,
    outcome: source.outcome,
    turnsUsed: source.turnsUsed,
    ...(source.reason ? { reason: source.reason } : {}),
  };
  const config: GameConfig = {
    id,
    title: source.target.title,
    revid: article.revid,
    category: source.target.category,
    redirects,
    article: article.markdown,
    revealCategory: true,
    guesser,
    answerer,
    guesserAuto: true,
    answererAuto: true,
    sourceGame,
    sourceEvents: source.events,
  };
  try {
    await d.games.start(config);
  } catch (e) {
    await d.links?.removeLink(fromGameId, id).catch(() => {});
    throw e;
  }
  return json(200, { id });
}

async function startGame(req: Request, body: any, visitor: string, d: RelayDeps): Promise<Response> {
  if (body.fromGameId !== undefined) return startComparisonGame(body, visitor, d);
  if (body.mode === "human") return startHumanGame(req, body, visitor, d);
  const title = String(body.title ?? "").trim().slice(0, 300);
  if (!title) return gameError(400, "bad_title", "Pick something first.");

  const status = await d.caps.status(visitor);
  if (!status.available) return gameError(429, "daily_budget", CAPS_MESSAGES.daily_budget!);
  if (status.gamesLeft <= 0) return gameError(429, "visitor_limit", CAPS_MESSAGES.visitor_limit!);
  if (!(await d.caps.useJudge(visitor))) return gameError(429, "limit", "Too many tries today.");

  let article;
  try {
    article = await fetchArticle(title, d.fetch);
  } catch (e) {
    if (/^no Wikipedia article/.test((e as Error).message)) return gameError(404, "no_article", "Wikipedia has no article by that name.");
    return gameError(502, "wikipedia", "Couldn't reach Wikipedia. Try again.");
  }
  if (article.markdown.length > MAX_ARTICLE_CHARS) return gameError(422, "unsupported", "That article is too long to play.");
  const [{ category, usage: classifyUsage }, redirects] = await Promise.all([
    classifyCategory(d.jev, article.title, article.summary),
    fetchRedirects(article.title, d.fetch).catch(() => []),
  ]);
  if (classifyUsage.cost > 0) await d.caps.addCost?.(classifyUsage.cost);
  if (!category) return gameError(422, "unsupported", "That one can't be played.");

  const id = crypto.randomUUID();
  const resolved = await d.caps.pickAiModels();
  if (!resolved) return gameError(429, "daily_budget", CAPS_MESSAGES.daily_budget!);
  const { guesser, answerer } = resolved;
  const claim = await d.caps.claimGame(visitor, id, {
    models: [guesser, answerer],
    recent: { mode: "ai", category, guesser, answerer },
  });
  if ("error" in claim) return gameError(429, claim.error, CAPS_MESSAGES[claim.error] ?? "No free games right now.");

  const config: GameConfig = {
    id,
    title: article.title,
    revid: article.revid,
    category,
    redirects,
    article: article.markdown,
    revealCategory: body.reveal === true,
    guesser,
    answerer,
    guesserAuto: true,
    answererAuto: true,
  };
  await d.games.start(config);
  return json(200, { id });
}

// What a game's page shows: the archive's copy once it's finished, else the
// live game (which may also be done and not yet archived: its stream replays it).
async function viewGame(id: string, req: Request, d: RelayDeps): Promise<Response> {
  const notFound = () => gameError(404, "not_found", "Game not found.");
  if (!UUID.test(id)) return notFound();
  const result = await d.games.finished(id);
  if (result) {
    if (result.guesser === "human") {
      const comparedAi = d.links ? await d.links.linkedAiGame(id) : null;
      return json(
        200,
        { status: "finished", result, ...(comparedAi ? { comparedAi } : {}) } satisfies GameView,
        { "Cache-Control": "no-store" },
      );
    }
    return json(200, { status: "finished", result } satisfies GameView);
  }
  const playToken = readCookie(req, HUMAN_COOKIE) ?? undefined;
  const a = await d.games.access(id, playToken);
  if (!a) return notFound();
  if (a.mode === "human") {
    return json(200, { status: "live", mode: "human", canPlay: !!a.canPlay } satisfies GameView, { "Cache-Control": "no-store" });
  }
  return json(200, { status: "live" } satisfies GameView);
}

const TURN_ERROR_STATUS: Record<TurnErrorCode, number> = {
  not_found: 404,
  not_human: 400,
  forbidden: 403,
  finished: 409,
  busy: 409,
  budget: 429,
  unavailable: 503,
  error: 502,
};

async function humanTurn(id: string, req: Request, body: any, d: RelayDeps): Promise<Response> {
  if (!d.games.turn) return gameError(404, "not_found", "Not supported.");
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text || text.length > MAX_HUMAN_TEXT) return gameError(400, "bad_text", "Keep it between 1 and 300 characters.");
  const playToken = readCookie(req, HUMAN_COOKIE) ?? undefined;
  const r = await d.games.turn(id, { text, playToken });
  if (!r.ok) return json(TURN_ERROR_STATUS[r.code], { error: r.code, message: r.message }, { "Cache-Control": "no-store" });
  return json(200, { event: r.event, ...(r.result ? { result: r.result } : {}) }, { "Cache-Control": "no-store" });
}

async function humanGiveUp(id: string, req: Request, d: RelayDeps): Promise<Response> {
  if (!d.games.giveUp) return gameError(404, "not_found", "Not supported.");
  const playToken = readCookie(req, HUMAN_COOKIE) ?? undefined;
  const r = await d.games.giveUp(id, playToken);
  if (!r.ok) return json(TURN_ERROR_STATUS[r.code], { error: r.code, message: r.message }, { "Cache-Control": "no-store" });
  return json(200, { result: r.result }, { "Cache-Control": "no-store" });
}

async function resumeGame(id: string, d: RelayDeps): Promise<Response> {
  const r = await d.games.resume(id);
  if (r === "ok") return json(200, { ok: true });
  if (r === "expired") return gameError(410, "expired", "That game timed out.");
  return gameError(409, "not_paused", "That game isn't paused.");
}

// A viewer flags a wrong answer or note, on one turn or the whole game. The
// report keeps a snapshot of the game; nothing about the viewer is stored.
async function report(body: any, visitor: string, d: RelayDeps): Promise<Response> {
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text || text.length > MAX_REPORT_CHARS) return gameError(400, "bad_text", "Say what's wrong, in up to 1000 characters.");
  const turn = body.turn ?? null;
  if (turn !== null && !(Number.isInteger(turn) && turn > 0)) return gameError(400, "bad_turn", "Pick a turn.");
  const id = typeof body.gameId === "string" ? body.gameId : "";
  const source = UUID.test(id) && d.feedback ? await d.feedback.source(id) : null;
  if (!source) return gameError(404, "not_found", "No such game.");
  const snapshot = reportSnapshot(source, turn);
  if (!snapshot) return gameError(400, "bad_turn", "Pick a turn.");
  if (!(await d.caps.useReport(visitor))) return gameError(429, "limit", "That's enough reports for today.");
  await d.feedback!.add({ gameId: id, turn, kind: "factual_error", text, snapshot });
  return json(200, { ok: true });
}

// State-changing requests must come from our own pages.
const sameOrigin = (req: Request) => req.headers.get("Origin") === new URL(req.url).origin;

// How a thing has gone before, counted under the article the title redirects to.
async function gameStats(title: string, visitor: string, d: RelayDeps): Promise<Response> {
  title = title.trim().slice(0, 300);
  if (!title || !d.stats) return json(200, { played: 0, stumped: 0, lastId: null, lastStumpedId: null });
  if (d.caps.useStats && !(await d.caps.useStats(visitor))) return json(429, { error: "limit" });
  const target = await resolveTitle(title, d.fetch).catch(() => title);
  return new Response(JSON.stringify(await d.stats(target)), {
    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=60" },
  });
}

const cached = (data: unknown) =>
  new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=60" } });

async function siteStats(url: URL, visitor: string, d: RelayDeps): Promise<Response | null> {
  if (url.pathname === "/api/stats/site") {
    if (d.caps.useStats && !(await d.caps.useStats(visitor))) return json(429, { error: "limit" });
    return cached(d.site ? await d.site.stats() : { played: 0, stumped: 0, avgTurnsOnWins: null, guessers: [], answerers: [] });
  }
  if (url.pathname === "/api/stats/stumped") {
    if (d.caps.useStats && !(await d.caps.useStats(visitor))) return json(429, { error: "limit" });
    const before = url.searchParams.get("before")?.slice(0, 40) || undefined;
    return cached(d.site ? await d.site.stumped(before) : { games: [], more: false });
  }
  return null;
}

const MAX_BODY_BYTES = 300_000;

// Read a request body with a hard streaming byte cap so chunked bodies without
// Content-Length cannot exhaust memory before failing with 413.
async function readBoundedText(req: Request, maxBytes = MAX_BODY_BYTES): Promise<string | null> {
  const contentLength = Number(req.headers.get("Content-Length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) return null;
  if (!req.body) {
    const raw = await req.text();
    return raw.length > maxBytes ? null : raw;
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

const DEBUG_GAME = /^\/api\/debug\/games\/([\w-]{1,64})$/;

// The debug routes answer only to requests carrying a verified Cloudflare Access JWT.
// Fails closed (403) when Access is unconfigured or verification fails.
async function debugGate(req: Request, d: RelayDeps): Promise<Response | null> {
  if (!d.debugAccess || !(await d.debugAccess.verify(req))) {
    return json(403, { error: "forbidden" });
  }
  return null;
}

async function liveGames(debug: DebugApi, d: RelayDeps): Promise<LiveGameListing[]> {
  const recent = (await d.caps.recentGames?.()) ?? [];
  if (!recent.length) return [];
  const archived = debug.archivedByIds ? await debug.archivedByIds(recent.map((r) => r.id)) : new Map<string, ArchivedGameSummary>();
  return Promise.all(
    recent.map(async (r): Promise<LiveGameListing> => {
      const row = archived.get(r.id);
      if (row) {
        return {
          id: r.id,
          startedAt: r.startedAt,
          mode: r.mode,
          category: r.category,
          guesser: row.guesser,
          answerer: row.answerer,
          status: "archived",
          title: row.target_title,
          turns_used: row.turns_used,
          cost_usd: row.cost_usd,
          outcome: row.outcome,
          finished_at: row.finished_at,
        };
      }
      if (!debug.archivedByIds) {
        const hit = await debug.game(r.id);
        if (hit) {
          return {
            id: r.id,
            startedAt: r.startedAt,
            mode: r.mode,
            category: r.category,
            guesser: hit.game.guesser,
            answerer: hit.game.answerer,
            status: "archived",
            title: hit.game.target_title,
            turns_used: hit.game.turns_used,
            cost_usd: hit.game.cost_usd,
            outcome: hit.game.outcome,
            finished_at: hit.game.finished_at,
          };
        }
      }
      const snap = d.games.debugSnapshot ? await d.games.debugSnapshot(r.id).catch(() => null) : null;
      if (!snap) return { ...r, status: "missing" };
      return {
        id: r.id,
        startedAt: snap.startedAt ?? r.startedAt,
        mode: r.mode,
        category: r.category,
        guesser: snap.game.guesser,
        answerer: snap.game.answerer,
        status: snap.status ?? "running",
        title: snap.game.target_title,
        turns_used: snap.game.turns_used,
        cost_usd: snap.game.cost_usd,
        outcome: snap.game.outcome,
        ...(snap.result.reason ? { reason: snap.result.reason } : {}),
        finished_at: snap.game.finished_at,
      };
    }),
  );
}

async function debugApi(url: URL, debug: DebugApi, d: RelayDeps): Promise<Response | null> {
  const p = url.searchParams;
  if (url.pathname === "/api/debug/live") return json(200, { games: await liveGames(debug, d) });
  if (url.pathname === "/api/debug/games") {
    const limit = p.has("limit") ? Number(p.get("limit")) : undefined;
    return json(200, { games: await debug.findGames({ q: p.get("q")?.slice(0, 200) ?? undefined, limit, before: p.get("before") ?? undefined }) });
  }
  if (url.pathname === "/api/debug/feedback") return json(200, { feedback: await debug.feedback(p.get("game")?.slice(0, 64) || undefined) });
  if (url.pathname === "/api/debug/things") return json(200, { things: await debug.things() });
  if (url.pathname === "/api/debug/bench/runs") {
    if (!debug.benchRuns) return null;
    return json(200, { runs: await debug.benchRuns() });
  }
  if (url.pathname === "/api/debug/bench/games") {
    if (!debug.benchGames) return null;
    const season = p.get("season")?.trim().slice(0, 100) ?? "";
    const run = p.get("run")?.trim().slice(0, 100) ?? "";
    if (!season || !run) return json(400, { error: "bad_request", message: "season and run are required" });
    let guesser = p.get("guesser")?.trim().slice(0, 200) || undefined;
    let effort = p.get("effort")?.trim().slice(0, 50) || undefined;
    if (guesser && !effort && guesser.includes("@")) {
      const at = guesser.indexOf("@");
      const model = guesser.slice(0, at);
      const parsedEffort = guesser.slice(at + 1);
      if (model && parsedEffort) {
        guesser = model;
        effort = parsedEffort;
      }
    }
    return json(
      200,
      await debug.benchGames({
        season,
        run,
        guesser,
        effort,
        target: p.get("target")?.trim().slice(0, 200) || undefined,
        outcome: p.get("outcome")?.trim().slice(0, 50) || undefined,
        category: p.get("category")?.trim().slice(0, 100) || undefined,
        tier: p.get("tier")?.trim().slice(0, 50) || undefined,
      }),
    );
  }
  if (url.pathname === "/api/debug/bench/game") {
    if (!debug.benchGame) return null;
    const season = p.get("season")?.trim().slice(0, 100) ?? "";
    const run = p.get("run")?.trim().slice(0, 100) ?? "";
    const id = p.get("id")?.trim().slice(0, 300) ?? "";
    if (!season || !run || !id) return json(400, { error: "bad_request", message: "season, run, and id are required" });
    const game = await debug.benchGame(season, run, id);
    return game ? json(200, game) : json(404, { error: "not_found" });
  }
  const m = url.pathname.match(DEBUG_GAME);
  if (!m) return null;
  const id = m[1]!;
  const game = (await debug.game(id)) ?? (d.games.debugSnapshot ? await d.games.debugSnapshot(id) : null);
  return game ? json(200, game) : json(404, { error: "not_found" });
}

const JEV_ROUTES = new Set(["/api/classify", "/api/classify-hits"]);

export async function handleApi(req: Request, visitor: string, d: RelayDeps): Promise<Response> {
  const path = new URL(req.url).pathname;
  if (req.method === "POST" && !sameOrigin(req)) return json(403, { error: "origin" });
  if (req.method === "GET" && path === "/api/free/status") return json(200, await d.caps.status(visitor));
  if (req.method === "GET" && path === "/api/stats") return gameStats(new URL(req.url).searchParams.get("title") ?? "", visitor, d);
  if (req.method === "GET" && path.startsWith("/api/stats/")) return (await siteStats(new URL(req.url), visitor, d)) ?? json(404, { error: "not_found" });
  if (path === "/api/debug" || path.startsWith("/api/debug/")) {
    const res = (await debugGate(req, d)) ?? (req.method !== "GET" ? json(405, { error: "method" }) : d.debug && (await debugApi(new URL(req.url), d.debug, d))) ?? json(404, { error: "not_found" });
    res.headers.set("Cache-Control", "no-store");
    return res;
  }
  const game = path.match(GAME);
  if (game && req.method === "GET" && game[2] === "events") return d.games.events(game[1]!, req);
  const page = path.match(GAME_PAGE);
  if (page && req.method === "GET") return viewGame(page[1]!, req, d);
  if (game && req.method === "POST" && game[2] === "resume") return resumeGame(game[1]!, d);
  if (game && req.method === "POST" && game[2] === "give-up") return humanGiveUp(game[1]!, req, d);
  if (req.method !== "POST") return json(405, { error: "method" });

  const raw = await readBoundedText(req);
  if (raw === null) return json(413, { error: "too_large" });
  let body: any = {};
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    return json(400, { error: "bad_json" });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return json(400, { error: "bad_json" });

  if (game && game[2] === "turn") return humanTurn(game[1]!, req, body, d);
  if (path === "/api/feedback") return report(body, visitor, d);
  if (path === "/api/games") return startGame(req, body, visitor, d);

  if (JEV_ROUTES.has(path)) {
    if (!(await d.caps.useJudge(visitor))) return json(429, { error: "limit" });
    if (path === "/api/classify-hits") {
      const hits = (Array.isArray(body.hits) ? body.hits : []).slice(0, 8).map((h: any) => ({
        title: String(h?.title ?? "").slice(0, 200),
        description: String(h?.description ?? "").slice(0, 300),
      }));
      const categories = await classifyMany(d.jev, hits, async (u) => {
        if (u.cost > 0) await d.caps.addCost?.(u.cost);
      });
      return json(200, { categories });
    }
    const title = String(body.title ?? "").slice(0, 300);
    const summary = String(body.summary ?? "").slice(0, 4000);
    const { category, confidence, usage } = await classifyCategory(d.jev, title, summary);
    if (usage.cost > 0) await d.caps.addCost?.(usage.cost);
    return json(200, { category, confidence });
  }

  return json(404, { error: "not_found" });
}
