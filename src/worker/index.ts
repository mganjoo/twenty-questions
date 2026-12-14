import { DurableObject } from "cloudflare:workers";
import { type AccessCache, hasSuspiciousPath, resolveDebugAccess } from "../auth/access";
import { type ClaimGameOptions, SplitCaps, type UnavailableReason } from "../relay/caps";
import { handleApi } from "../relay/handler";
import { D1Archive } from "../server/archive";
import { depsFor, jevFor } from "../server/deps";
import { GameRun, type GameConfig, type HumanTurnInput, type RunnerStore } from "../server/runner";

interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  // Deploys are tagged with the git sha (deploy.yml); the version id otherwise.
  VERSION: WorkerVersionMetadata;
  OPENROUTER_API_KEY: string;
  // Optional direct-provider keys for free-tier routing (FREE_ROUTES). Kept out of
  // cloudflare.config.ts so deploys succeed before they're provisioned.
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  GEMINI_API_KEY?: string;
  JEV_API_KEY: string;
  // Local dev only: base URL of a fake upstream (<base>/openrouter, <base>/openai, <base>/anthropic, <base>/google, <base>/jev).
  DEV_UPSTREAM?: string;
  // Optional Worker secrets/vars for Cloudflare Access JWT verification on /api/debug/*.
  // Kept out of cloudflare.config.ts so deploys succeed before Access is provisioned.
  CF_ACCESS_TEAM?: string;
  CF_ACCESS_AUD?: string;
  CF_ACCESS_EMAILS?: string;
}

const accessCache: { current: AccessCache | undefined } = { current: undefined };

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
  useJudge(visitor: string) {
    return this.caps.useJudge(visitor);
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
  recentGames() {
    return this.caps.recentGames();
  }
}

const MAX_ALARM_RETRIES = 5;

export class GameRunner extends DurableObject<Env> {
  private readonly game: GameRun;
  private alarmErrors = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const s = ctx.storage;
    const store: RunnerStore = {
      get: (k) => s.get(k),
      put: (k, v) => s.put(k, v),
      list: (prefix) => s.list({ prefix }),
      delete: (k) => s.delete(k).then(() => {}),
    };
    const version = env.VERSION.tag || env.VERSION.id || "dev";
    this.game = new GameRun(store, new D1Archive(env.DB, version), version);
  }

  async start(config: GameConfig) {
    const alarmAt = await this.game.init(config);
    await this.ctx.storage.setAlarm(alarmAt ?? Date.now());
  }

  async resume() {
    const r = await this.game.resume();
    if (r === "ok") {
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
    const human = await this.game.expireHuman();
    if (human.handled) {
      if (human.again !== undefined) await this.ctx.storage.setAlarm(human.again);
      return;
    }
    try {
      // Each AI alarm advances one step and returns `now()` for the next step
      // (fresh subrequest budget), `at + PAUSE_MS` when paused, or `undefined` when done.
      const again = await this.game.run((config) => depsFor(this.depsEnv(), config));
      this.alarmErrors = 0;
      if (again !== undefined) await this.ctx.storage.setAlarm(again);
    } catch (e) {
      console.error("game alarm error", (e as Error).message);
      if (this.alarmErrors < MAX_ALARM_RETRIES) {
        this.alarmErrors++;
        try {
          await this.ctx.storage.setAlarm(Date.now() + 2_000 * this.alarmErrors);
          return;
        } catch {}
      }
      throw e;
    }
  }

  access(playToken?: string) {
    return this.game.access(playToken);
  }

  async turn(input: HumanTurnInput) {
    const r = await this.game.playTurn(input, (config) => depsFor(this.depsEnv(), config));
    if (r.ok) {
      if (r.result) {
        await this.ctx.storage.deleteAlarm();
      } else if ((await this.ctx.storage.getAlarm()) === null) {
        const next = await this.game.humanAlarm();
        if (next !== undefined) await this.ctx.storage.setAlarm(next);
      }
    }
    return r;
  }

  async giveUp(playToken?: string) {
    const r = await this.game.giveUp(playToken);
    if (r.ok) await this.ctx.storage.deleteAlarm();
    return r;
  }

  reportSource() {
    return this.game.reportSource();
  }

  debugSnapshot() {
    return this.game.debugSnapshot();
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
  try {
    return await handleApi(req, visitor, {
      caps,
      jev: jevFor(env),
      links: archiveFor(env),
      stats: (title) => archiveFor(env).stats(title),
      debug: archiveFor(env),
      feedback: {
        source: async (id) => (await games.getByName(id).reportSource()) ?? (await archiveFor(env).reportSource(id)),
        add: (r) => archiveFor(env).addFeedback(r),
      },
      debugAccess: resolveDebugAccess(env, req, accessCache),
      games: {
        start: (config) => games.getByName(config.id).start(config),
        resume: (id) => games.getByName(id).resume(),
        events: (id, r) => games.getByName(id).fetch(r),
        access: (id, playToken) => games.getByName(id).access(playToken),
        finished: (id) => archiveFor(env).result(id),
        turn: (id, input) => games.getByName(id).turn(input),
        giveUp: (id, playToken) => games.getByName(id).giveUp(playToken),
        debugSnapshot: (id) => games.getByName(id).debugSnapshot(),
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

// Normalize cache key for /api/stats so arbitrary query params can't bust the edge cache.
function statsCacheKey(url: URL): Request | null {
  if (url.pathname === "/api/stats") {
    const clean = new URL(url.origin + url.pathname);
    const title = url.searchParams.get("title")?.trim();
    if (title) clean.searchParams.set("title", title.slice(0, 300));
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
