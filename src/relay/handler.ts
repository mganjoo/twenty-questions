import type { AccessVerifier } from "../auth/access";
import { type AuthDeps, type Session, handleAuth, readCookie, readSession } from "../auth/session";
import type { JevClient } from "../engine/jev";
import { classifyCategory, classifyMany } from "../engine/judge";
import { screenArticle } from "../engine/safety";
import { fetchArticle, fetchRedirects, resolveTitle } from "../engine/wiki";
import type { DebugGame, GameListing, GameStats, SiteStats, StumpedGame, ThingListing } from "../server/archive";
import { MAX_REPORT_CHARS, type FeedbackKind, type FeedbackRow, type ReportSource, reportSnapshot } from "../server/feedback";
import { pickRandomTargets, type HumanTarget } from "../server/humanPool";
import { hashPlayToken, randomPlayToken, type GameConfig, type GiveUpResult, type HumanTurnInput, type TurnErrorCode, type TurnResult } from "../server/runner";
import type { GameMode, GameView } from "../server/events";
import { CATEGORIES, type Category, type GameResult } from "../engine/types";
import { ANSWERER_TIERS, AUTO_ANSWERER, FREE_PAIR, isFreePair, isModel } from "../engine/models";
import { type CapsStatus, type ClaimGameOptions, visitorBucket } from "./caps";

type Awaitable<T> = T | Promise<T>;

export function isConnectEnabled(flag: string | undefined): boolean {
  const v = flag?.trim().toLowerCase();
  return v === "1" || v === "true";
}

export interface CapsApi {
  status(visitor: string): Awaitable<CapsStatus>;
  claimGame(visitor: string, gameId?: string, opts?: ClaimGameOptions): Awaitable<{ ok: true } | { error: string }>;
  claimUserGame?(owner: string): Awaitable<boolean>;
  pickAnswererModel(): Awaitable<string | null>;
  pickAiModels(): Awaitable<{ guesser: string; answerer: string } | null>;
  modelBudgetLeft?(model: string): Awaitable<boolean>;
  useJudge(visitor: string, opts?: { ignoreGlobal?: boolean }): Awaitable<boolean>;
  useReport(visitor: string): Awaitable<boolean>;
  useStats?(visitor: string): Awaitable<boolean>;
  addCost?(dollars: number, model?: string): Awaitable<void>;
}

export type ResumeResult = "ok" | "not_paused" | "expired" | "forbidden";

export interface GamesApi {
  // `key` is the player's OpenRouter key, for games they pay for. The runner keeps it in memory only.
  start(config: GameConfig, key?: string): Promise<void>;
  // Without a session, only a free game resumes.
  resume(id: string, key?: string, owner?: string): Promise<ResumeResult>;
  events(id: string, req: Request): Promise<Response>;
  // A game still in its runner, and whether `owner` (unset: no session) could carry it on. Null if there's none.
  access(id: string, owner?: string, playToken?: string): Promise<{ mine: boolean; mode?: GameMode; canPlay?: boolean } | null>;
  // A finished game from the archive.
  finished(id: string): Promise<GameResult | null>;
  // Interactive human-guesser endpoints.
  turn?(id: string, input: HumanTurnInput, key?: string): Promise<TurnResult>;
  giveUp?(id: string, playToken?: string): Promise<GiveUpResult>;
}

// Read-only views of archived games for the debug page.
export interface DebugApi {
  findGames(o: { q?: string; limit?: number; before?: string }): Promise<GameListing[]>;
  things(): Promise<ThingListing[]>;
  game(id: string): Promise<DebugGame | null>;
  feedback(game?: string): Promise<FeedbackRow[]>;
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

export interface RelayDeps {
  caps: CapsApi;
  games: GamesApi;
  jev: JevClient;
  // Unset when OpenRouter Connect is disabled or the session secret isn't configured: then nobody can connect.
  auth?: AuthDeps;
  // Feature flag for OpenRouter Connect. When false, /api/auth/* returns 503, sessions are ignored,
  // and all games run on the site's free auto budgets. Defaults to Boolean(auth) when omitted.
  connectEnabled?: boolean;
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

const humanCookie = (id: string, token: string, secure: boolean) =>
  `${HUMAN_COOKIE}=${token}; Path=/api/games/${id}; Max-Age=86400; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GAME = /^\/api\/games\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(events|resume|turn|give-up)$/;
const GAME_PAGE = /^\/api\/games\/([^/]+)$/;

async function startHumanGame(req: Request, body: any, visitor: string, session: Session | null, d: RelayDeps, connectEnabled: boolean): Promise<Response> {
  const category = body.category;
  if (!isCategory(category)) return gameError(400, "bad_category", "Pick a category first.");
  let requested: unknown = AUTO_ANSWERER;
  let answererAuto = true;
  if (connectEnabled) {
    requested = body.answerer ?? AUTO_ANSWERER;
    answererAuto = requested === AUTO_ANSWERER;
    if (!answererAuto && !isModel(requested)) return gameError(400, "bad_model", "Pick a model from the list.");
    if (!session && !answererAuto) return gameError(402, "needs_key", "Connect OpenRouter to play.");
  }
  if (!session) {
    const status = await d.caps.status(visitor);
    if (!status.humanAvailable) return gameError(429, "daily_budget", CAPS_MESSAGES.daily_budget!);
    if (status.humanGamesLeft <= 0) return gameError(429, "visitor_limit", CAPS_MESSAGES.visitor_limit!);
  }

  const candidates = (d.pickTargets ?? pickRandomTargets)(category, HUMAN_POOL_TRIES);
  let picked: { title: string; revid: number; markdown: string; redirects: string[]; themes: string[] } | null = null;
  for (const candidate of candidates) {
    try {
      const article = await fetchArticle(candidate.title, d.fetch);
      if (article.markdown.length > MAX_ARTICLE_CHARS) continue;
      if (screenArticle(article.title, article.markdown).blocked) continue;
      const redirects = await fetchRedirects(article.title, d.fetch).catch(() => []);
      picked = { title: article.title, revid: article.revid, markdown: article.markdown, redirects, themes: [...candidate.themes] };
      break;
    } catch {
      continue;
    }
  }
  if (!picked) return gameError(502, "wikipedia", "Couldn't pick a secret right now. Try again.");

  const id = crypto.randomUUID();
  let answerer: string;
  if (session) {
    answerer = answererAuto ? ANSWERER_TIERS[0] : (requested as string);
    const ownerKey = session.identified ? session.owner : `anon:${visitorBucket(visitor)}`;
    if (d.caps.claimUserGame && !(await d.caps.claimUserGame(ownerKey))) {
      return gameError(429, "visitor_limit", "Too many games today.");
    }
  } else {
    const resolved = await d.caps.pickAnswererModel();
    if (!resolved) return gameError(429, "daily_budget", CAPS_MESSAGES.daily_budget!);
    answerer = resolved;
    // Human games enforce daily caps without holding an idle AI concurrency slot between turns.
    const claim = await d.caps.claimGame(visitor, id, { holdSlot: false, models: [answerer] });
    if ("error" in claim) return gameError(429, claim.error, CAPS_MESSAGES[claim.error] ?? "No free games right now.");
  }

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
    answererAuto,
    mode: "human",
    themes: picked.themes,
    playTokenHash,
    payer: session ? { kind: "user", owner: session.owner } : { kind: "free", visitor },
  };
  await d.games.start(config);
  const secure = new URL(req.url).protocol === "https:";
  return json(200, { id }, { "Cache-Control": "no-store", "Set-Cookie": humanCookie(id, playToken, secure) });
}

async function startGame(req: Request, body: any, visitor: string, session: Session | null, d: RelayDeps, connectEnabled: boolean): Promise<Response> {
  if (body.mode === "human") return startHumanGame(req, body, visitor, session, d, connectEnabled);
  const title = String(body.title ?? "").trim().slice(0, 300);
  if (!title) return gameError(400, "bad_title", "Pick something first.");

  let requestedGuesser: string | undefined;
  let requestedAnswerer: string | undefined;
  if (connectEnabled) {
    const guesser = body.guesser ?? FREE_PAIR.guesser;
    const answerer = body.answerer ?? FREE_PAIR.answerer;
    if (!isModel(guesser) || !isModel(answerer)) return gameError(400, "bad_model", "Pick a model from the list.");
    // A connected player's games all run on their key; otherwise only the free pair, on the site's.
    if (!session && !isFreePair({ guesser, answerer })) return gameError(402, "needs_key", "Connect OpenRouter to play.");
    requestedGuesser = guesser;
    requestedAnswerer = answerer;
    if (!session) {
      const status = await d.caps.status(visitor);
      if (!status.available) return gameError(429, "daily_budget", CAPS_MESSAGES.daily_budget!);
      if (d.caps.modelBudgetLeft && !((await d.caps.modelBudgetLeft(guesser)) && (await d.caps.modelBudgetLeft(answerer)))) {
        return gameError(429, "daily_budget", CAPS_MESSAGES.daily_budget!);
      }
      if (status.gamesLeft <= 0) return gameError(429, "visitor_limit", CAPS_MESSAGES.visitor_limit!);
    }
  } else {
    const status = await d.caps.status(visitor);
    if (!status.available) return gameError(429, "daily_budget", CAPS_MESSAGES.daily_budget!);
    if (status.gamesLeft <= 0) return gameError(429, "visitor_limit", CAPS_MESSAGES.visitor_limit!);
  }
  if (!(await d.caps.useJudge(visitor, { ignoreGlobal: !!session }))) return gameError(429, "limit", "Too many tries today.");

  let article;
  try {
    article = await fetchArticle(title, d.fetch);
  } catch (e) {
    if (/^no Wikipedia article/.test((e as Error).message)) return gameError(404, "no_article", "Wikipedia has no article by that name.");
    return gameError(502, "wikipedia", "Couldn't reach Wikipedia. Try again.");
  }
  if (article.markdown.length > MAX_ARTICLE_CHARS) return gameError(422, "unsupported", "That article is too long to play.");
  if (screenArticle(article.title, article.markdown).blocked) return gameError(422, "unsupported", "That one can't be played.");
  const [{ category, usage: classifyUsage }, redirects] = await Promise.all([
    classifyCategory(d.jev, article.title, article.summary),
    fetchRedirects(article.title, d.fetch).catch(() => []),
  ]);
  if (classifyUsage.cost > 0) await d.caps.addCost?.(classifyUsage.cost);
  if (!category) return gameError(422, "unsupported", "That one can't be played.");

  const id = crypto.randomUUID();
  let guesser: string;
  let answerer: string;
  let guesserAuto = false;
  let answererAuto = false;
  if (connectEnabled && session) {
    guesser = requestedGuesser!;
    answerer = requestedAnswerer!;
    const ownerKey = session.identified ? session.owner : `anon:${visitorBucket(visitor)}`;
    if (d.caps.claimUserGame && !(await d.caps.claimUserGame(ownerKey))) {
      return gameError(429, "visitor_limit", "Too many games today.");
    }
  } else if (connectEnabled) {
    guesser = requestedGuesser!;
    answerer = requestedAnswerer!;
    const claim = await d.caps.claimGame(visitor, id, { models: [guesser, answerer] });
    if ("error" in claim) return gameError(429, claim.error, CAPS_MESSAGES[claim.error] ?? "No free games right now.");
  } else {
    const resolved = await d.caps.pickAiModels();
    if (!resolved) return gameError(429, "daily_budget", CAPS_MESSAGES.daily_budget!);
    guesser = resolved.guesser;
    answerer = resolved.answerer;
    guesserAuto = true;
    answererAuto = true;
    const claim = await d.caps.claimGame(visitor, id, { models: [guesser, answerer] });
    if ("error" in claim) return gameError(429, claim.error, CAPS_MESSAGES[claim.error] ?? "No free games right now.");
  }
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
    ...(guesserAuto ? { guesserAuto: true } : {}),
    ...(answererAuto ? { answererAuto: true } : {}),
    payer: session ? { kind: "user", owner: session.owner } : { kind: "free", visitor },
  };
  await d.games.start(config, session?.key);
  return json(200, { id });
}

// What a game's page shows: the archive's copy once it's finished, else the
// live game (which may also be done and not yet archived: its stream replays it).
async function viewGame(id: string, req: Request, session: Session | null, d: RelayDeps, connectEnabled: boolean): Promise<Response> {
  const notFound = () => gameError(404, "not_found", "Game not found.");
  if (!UUID.test(id)) return notFound();
  const result = await d.games.finished(id);
  if (result) return json(200, { status: "finished", result } satisfies GameView);
  const playToken = readCookie(req, HUMAN_COOKIE) ?? undefined;
  const a = await d.games.access(id, session?.owner, playToken);
  if (!a) return notFound();
  const resume = a.mine ? "yes" : session ? "no" : connectEnabled ? "connect" : "no";
  if (a.mode === "human") {
    return json(200, { status: "live", resume, mode: "human", canPlay: !!a.canPlay } satisfies GameView, { "Cache-Control": "no-store" });
  }
  return json(200, { status: "live", resume } satisfies GameView);
}

const TURN_ERROR_STATUS: Record<TurnErrorCode, number> = {
  not_found: 404,
  not_human: 400,
  forbidden: 403,
  finished: 409,
  busy: 409,
  needs_key: 401,
  key_invalid: 401,
  key_out_of_credit: 402,
  budget: 429,
  unavailable: 503,
  error: 502,
};

async function humanTurn(id: string, req: Request, body: any, session: Session | null, d: RelayDeps): Promise<Response> {
  if (!d.games.turn) return gameError(404, "not_found", "Not supported.");
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text || text.length > MAX_HUMAN_TEXT) return gameError(400, "bad_text", "Keep it between 1 and 300 characters.");
  const playToken = readCookie(req, HUMAN_COOKIE) ?? undefined;
  const r = await d.games.turn(id, { text, playToken }, session?.key);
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

async function resumeGame(id: string, session: Session | null, d: RelayDeps): Promise<Response> {
  const r = await d.games.resume(id, session?.key, session?.owner);
  if (r === "ok") return json(200, { ok: true });
  if (r === "forbidden" && !session) return gameError(401, "needs_key", "Connect OpenRouter to carry on.");
  if (r === "forbidden") return gameError(403, "forbidden", "That game isn't yours.");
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

async function debugApi(url: URL, d: DebugApi): Promise<Response | null> {
  const p = url.searchParams;
  if (url.pathname === "/api/debug/games") {
    const limit = p.has("limit") ? Number(p.get("limit")) : undefined;
    return json(200, { games: await d.findGames({ q: p.get("q")?.slice(0, 200) ?? undefined, limit, before: p.get("before") ?? undefined }) });
  }
  if (url.pathname === "/api/debug/feedback") return json(200, { feedback: await d.feedback(p.get("game")?.slice(0, 64) || undefined) });
  if (url.pathname === "/api/debug/things") return json(200, { things: await d.things() });
  const m = url.pathname.match(DEBUG_GAME);
  if (!m) return null;
  const game = await d.game(m[1]!);
  return game ? json(200, game) : json(404, { error: "not_found" });
}

const JEV_ROUTES = new Set(["/api/classify", "/api/classify-hits"]);

export async function handleApi(req: Request, visitor: string, d: RelayDeps): Promise<Response> {
  const path = new URL(req.url).pathname;
  const connectEnabled = d.connectEnabled === false ? false : Boolean(d.auth);
  const auth = connectEnabled ? d.auth : undefined;
  if (req.method === "POST" && !sameOrigin(req)) return json(403, { error: "origin" });
  if (path.startsWith("/api/auth/")) {
    if (!auth) return json(503, { error: "auth_unavailable" });
    return (await handleAuth(req, path, auth)) ?? json(404, { error: "not_found" });
  }
  if (req.method === "GET" && path === "/api/free/status") return json(200, { connectEnabled, ...(await d.caps.status(visitor)) });
  if (req.method === "GET" && path === "/api/stats") return gameStats(new URL(req.url).searchParams.get("title") ?? "", visitor, d);
  if (req.method === "GET" && path.startsWith("/api/stats/")) return (await siteStats(new URL(req.url), visitor, d)) ?? json(404, { error: "not_found" });
  if (path === "/api/debug" || path.startsWith("/api/debug/")) {
    const res = (await debugGate(req, d)) ?? (req.method !== "GET" ? json(405, { error: "method" }) : d.debug && (await debugApi(new URL(req.url), d.debug))) ?? json(404, { error: "not_found" });
    res.headers.set("Cache-Control", "no-store");
    return res;
  }
  const game = path.match(GAME);
  if (game && req.method === "GET" && game[2] === "events") return d.games.events(game[1]!, req);
  const page = path.match(GAME_PAGE);
  if (page && req.method === "GET") return viewGame(page[1]!, req, auth ? await readSession(req, auth) : null, d, connectEnabled);
  if (game && req.method === "POST" && game[2] === "resume") return resumeGame(game[1]!, auth ? await readSession(req, auth) : null, d);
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

  if (game && game[2] === "turn") return humanTurn(game[1]!, req, body, auth ? await readSession(req, auth) : null, d);
  if (path === "/api/feedback") return report(body, visitor, d);
  if (path === "/api/games") return startGame(req, body, visitor, auth ? await readSession(req, auth) : null, d, connectEnabled);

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
