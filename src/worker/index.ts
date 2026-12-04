import { DurableObject } from "cloudflare:workers";
import { type AccessCache, hasSuspiciousPath, resolveDebugAccess } from "../auth/access";
import { Sealer } from "../auth/seal";
import type { AuthDeps } from "../auth/session";
import { type ClaimGameOptions, SplitCaps, type UnavailableReason } from "../relay/caps";
import { handleApi, isConnectEnabled } from "../relay/handler";
import { D1Archive } from "../server/archive";
import { depsFor, devUpstream, isLocal, jevFor, openrouterBase } from "../server/deps";
import { GameRun, type GameConfig, type HumanTurnInput, type RunnerStore } from "../server/runner";

interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  // Deploys are tagged with the git sha (deploy.yml); the version id otherwise.
  VERSION: WorkerVersionMetadata;
  OPENROUTER_API_KEY: string;
  // Optional direct-provider keys for free-tier routing (FREE_ROUTES). Kept out of
  // cloudflare.config.ts like SESSION_SECRET so deploys succeed before they're provisioned.
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  GEMINI_API_KEY?: string;
  JEV_API_KEY: string;
  // Seals the session cookie that holds a player's OpenRouter key. To rotate,
  // move the old value to SESSION_SECRET_PREVIOUS and set a new one.
  SESSION_SECRET?: string;
  SESSION_SECRET_PREVIOUS?: string;
  // Optional feature flag ("1" or "true") enabling OpenRouter Connect sign-in
  // and manual model selection. Default off: all games run on free auto budgets.
  OPENROUTER_CONNECT?: string;
  // Local dev only: base URL of a fake upstream (<base>/openrouter, <base>/openai, <base>/anthropic, <base>/google, <base>/auth, <base>/jev).
  DEV_UPSTREAM?: string;
  // Optional Worker secrets/vars for Cloudflare Access JWT verification on /api/debug/*.
  // Kept out of cloudflare.config.ts so deploys succeed before Access is provisioned.
  CF_ACCESS_TEAM?: string;
  CF_ACCESS_AUD?: string;
  CF_ACCESS_EMAILS?: string;
}

const DEV_SESSION_SECRET = "local dev only, not a secret, 32+ chars";

let sealer: { id: string; sealer: Promise<Sealer> } | undefined;
const accessCache: { current: AccessCache | undefined } = { current: undefined };
// Sign-in is off (auth routes answer 503) unless OPENROUTER_CONNECT is enabled
// and a usable session secret is configured; the rest of the API carries on.
async function authFor(env: Env, req: Request): Promise<AuthDeps | undefined> {
  if (!isConnectEnabled(env.OPENROUTER_CONNECT)) return undefined;
  const dev = devUpstream(env);
  // The fixed dev secret only for a local fake upstream and a request to this machine.
  const current = env.SESSION_SECRET || (dev && isLocal(req.url) ? DEV_SESSION_SECRET : undefined);
  if (!current) return undefined;
  const id = `${current}\n${env.SESSION_SECRET_PREVIOUS ?? ""}`;
  if (sealer?.id !== id) sealer = { id, sealer: Sealer.from(current, env.SESSION_SECRET_PREVIOUS || undefined) };
  try {
    return { sealer: await sealer.sealer, apiBase: openrouterBase(env), authUrl: dev ? `${dev}/auth` : undefined };
  } catch {
    console.error("SESSION_SECRET is unusable; sign-in is off");
    return undefined;
  }
}

export class CapsStore extends DurableObject<Env> {
  private readonly caps: SplitCaps;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const s = ctx.storage;
    this.caps = new SplitCaps({
      get: (k) => s.get(k),
      put: (k, v) => s.put(k, v),
      deleteAll: () => s.deleteAll(),
    });
  }

  status(visitor: string) {
    return this.caps.status(visitor);
  }
  claimGame(visitor: string, gameId?: string, opts?: ClaimGameOptions) {
    return this.caps.claimGame(visitor, gameId, opts);
  }
  releaseGame(gameId: string) {
    return this.caps.releaseGame(gameId);
  }
  claimUserGame(owner: string) {
    return this.caps.claimUserGame(owner);
  }
  useJudge(visitor: string, opts?: { ignoreGlobal?: boolean }) {
    return this.caps.useJudge(visitor, opts);
  }
  useReport(visitor: string) {
    return this.caps.useReport(visitor);
  }
  useStats(visitor: string) {
    return this.caps.useStats(visitor);
  }
  budgetLeft() {
    return this.caps.budgetLeft();
  }
  modelBudgetLeft(model: string) {
    return this.caps.modelBudgetLeft(model);
  }
  modelUsable(model: string) {
    return this.caps.modelUsable(model);
  }
  markModelUnavailable(model: string, reason: UnavailableReason) {
    return this.caps.markModelUnavailable(model, reason);
  }
  pickAnswererModel() {
    return this.caps.pickAnswererModel();
  }
  pickGuesserModel() {
    return this.caps.pickGuesserModel();
  }
  pickAiModels() {
    return this.caps.pickAiModels();
  }
  addCost(dollars: number, model?: string) {
    return this.caps.addCost(dollars, model);
  }
}

export class GameRunner extends DurableObject<Env> {
  private readonly game: GameRun;
  // The player's OpenRouter key, in memory only, for the run in progress or
  // about to start. Never written to storage.
  private key: string | undefined;
  // Bumped whenever a key is handed over, so a run that's ending doesn't drop a newer one.
  private handoff = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const s = ctx.storage;
    const store: RunnerStore = {
      get: (k) => s.get(k),
      put: (k, v) => s.put(k, v),
      list: (prefix) => s.list({ prefix }),
    };
    this.game = new GameRun(store, new D1Archive(env.DB, env.VERSION.tag || env.VERSION.id || "dev"));
  }

  async start(config: GameConfig, key?: string) {
    await this.game.init(config);
    if (config.mode === "human") return;
    this.key = key;
    this.handoff++;
    await this.ctx.storage.setAlarm(Date.now());
  }

  // No key or owner for a free game.
  async resume(key?: string, owner?: string) {
    const r = await this.game.resume(owner);
    if (r === "ok") {
      this.key = key;
      this.handoff++;
      await this.ctx.storage.setAlarm(Date.now());
    }
    return r;
  }

  private depsEnv() {
    return {
      OPENROUTER_API_KEY: this.env.OPENROUTER_API_KEY,
      OPENAI_API_KEY: this.env.OPENAI_API_KEY,
      ANTHROPIC_API_KEY: this.env.ANTHROPIC_API_KEY,
      GEMINI_API_KEY: this.env.GEMINI_API_KEY,
      JEV_API_KEY: this.env.JEV_API_KEY,
      DEV_UPSTREAM: this.env.DEV_UPSTREAM,
      CAPS: this.ctx.exports.CapsStore,
    };
  }

  async alarm() {
    const handoff = this.handoff;
    try {
      const again = await this.game.run((config) => depsFor(this.depsEnv(), config, this.key));
      if (again !== undefined && handoff === this.handoff) await this.ctx.storage.setAlarm(again);
    } finally {
      if (handoff === this.handoff) this.key = undefined;
    }
  }

  access(owner?: string, playToken?: string) {
    return this.game.access(owner, playToken);
  }

  turn(input: HumanTurnInput, key?: string) {
    return this.game.playTurn(input, (config) => depsFor(this.depsEnv(), config, key));
  }

  giveUp(playToken?: string) {
    return this.game.giveUp(playToken);
  }

  reportSource() {
    return this.game.reportSource();
  }

  async fetch(req: Request): Promise<Response> {
    const after = Number(req.headers.get("Last-Event-ID") ?? new URL(req.url).searchParams.get("after") ?? -1);
    const res = await this.game.stream(Number.isFinite(after) ? after : -1);
    return res ?? Response.json({ error: "not_found", message: "No such game." }, { status: 404 });
  }
}

// One per isolate, so the schema check runs once.
let archive: D1Archive | undefined;
const archiveFor = (env: Env) => (archive ??= new D1Archive(env.DB, env.VERSION.tag || env.VERSION.id || "dev"));

async function api(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const caps = ctx.exports.CapsStore.getByName("global");
  const games = ctx.exports.GameRunner;
  const visitor = req.headers.get("CF-Connecting-IP") ?? "local";
  const auth = await authFor(env, req);
  const connectEnabled = Boolean(auth);
  try {
    return await handleApi(req, visitor, {
      caps,
      jev: jevFor(env),
      auth,
      connectEnabled,
      stats: (title) => archiveFor(env).stats(title),
      site: { stats: () => archiveFor(env).siteStats(), stumped: (before) => archiveFor(env).stumped(before) },
      debug: archiveFor(env),
      feedback: {
        source: async (id) => (await games.getByName(id).reportSource()) ?? (await archiveFor(env).reportSource(id)),
        add: (r) => archiveFor(env).addFeedback(r),
      },
      debugAccess: resolveDebugAccess(env, req, accessCache),
      games: {
        start: (config, key) => games.getByName(config.id).start(config, key),
        resume: (id, key, owner) => games.getByName(id).resume(key, owner),
        events: (id, r) => games.getByName(id).fetch(r),
        access: (id, owner, playToken) => games.getByName(id).access(owner, playToken),
        finished: (id) => archiveFor(env).result(id),
        turn: (id, input, key) => games.getByName(id).turn(input, key),
        giveUp: (id, playToken) => games.getByName(id).giveUp(playToken),
      },
    });
  } catch (e) {
    // Only the error's name: a message could carry request details.
    console.error("api error", (e as Error).name);
    return Response.json({ error: "internal" }, { status: 500 });
  }
}

function withSecurityHeaders(res: Response, url: URL): Response {
  const headers = new Headers(res.headers);
  if (url.pathname === "/api/debug" || url.pathname.startsWith("/api/debug/")) {
    headers.set("Cache-Control", "no-store");
  }
  if (!headers.has("Referrer-Policy")) headers.set("Referrer-Policy", "same-origin");
  if (!headers.has("X-Content-Type-Options")) headers.set("X-Content-Type-Options", "nosniff");
  if (!headers.has("X-Frame-Options")) headers.set("X-Frame-Options", "DENY");
  if (!headers.has("Content-Security-Policy")) headers.set("Content-Security-Policy", "frame-ancestors 'none'");
  if (url.protocol === "https:" && !headers.has("Strict-Transport-Security")) {
    headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

// Normalize cache key for stats routes so arbitrary query params can't bust the edge cache.
function statsCacheKey(url: URL): Request | null {
  const clean = new URL(url.origin + url.pathname);
  if (url.pathname === "/api/stats") {
    const title = url.searchParams.get("title")?.trim();
    if (title) clean.searchParams.set("title", title.slice(0, 300));
    return new Request(clean.toString(), { method: "GET" });
  }
  if (url.pathname === "/api/stats/site") {
    return new Request(clean.toString(), { method: "GET" });
  }
  if (url.pathname === "/api/stats/stumped") {
    const before = url.searchParams.get("before");
    if (before) clean.searchParams.set("before", before.slice(0, 40));
    return new Request(clean.toString(), { method: "GET" });
  }
  return null;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (hasSuspiciousPath(req.url)) {
      return withSecurityHeaders(
        Response.json({ error: "bad_request" }, { status: 400, headers: { "Cache-Control": "no-store" } }),
        url,
      );
    }
    if (!url.pathname.startsWith("/api/")) return withSecurityHeaders(await env.ASSETS.fetch(req), url);
    // Stats are the same for everyone: serve them from the edge cache for a minute.
    const cacheKey = req.method === "GET" ? statsCacheKey(url) : null;
    if (cacheKey) {
      const hit = await caches.default.match(cacheKey);
      if (hit) return hit;
    }
    const res = withSecurityHeaders(await api(req, env, ctx), url);
    if (cacheKey && res.ok) ctx.waitUntil(caches.default.put(cacheKey, res.clone()));
    return res;
  },
} satisfies ExportedHandler<Env>;
