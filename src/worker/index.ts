import { DurableObject } from "cloudflare:workers";
import { Sealer } from "../auth/seal";
import type { AuthDeps } from "../auth/session";
import { TypeSafeJev } from "../engine/jev";
import { OpenRouterClient } from "../engine/openrouter";
import { Caps, DEFAULT_LIMITS, type CapsSnapshot } from "../relay/caps";
import { handleApi } from "../relay/handler";
import { D1Archive } from "../server/archive";
import { GameRun, type GameConfig, type RunDeps, type RunnerStore } from "../server/runner";

interface Env {
  ASSETS: Fetcher;
  CAPS: DurableObjectNamespace<CapsStore>;
  GAMES: DurableObjectNamespace<GameRunner>;
  DB: D1Database;
  // Deploys are tagged with the git sha (deploy.yml); the version id otherwise.
  VERSION: WorkerVersionMetadata;
  OPENROUTER_API_KEY: string;
  JEV_API_KEY: string;
  // Seals the session cookie that holds a player's OpenRouter key. To rotate,
  // move the old value to SESSION_SECRET_PREVIOUS and set a new one.
  SESSION_SECRET?: string;
  SESSION_SECRET_PREVIOUS?: string;
  // Local dev only: base URL of a fake OpenRouter (<base>/openrouter, <base>/auth) and Jev (<base>/jev).
  DEV_UPSTREAM?: string;
  // Comma-separated owner hashes allowed into /api/debug/* (cloudflare.config.ts).
  DEBUG_OWNERS?: string;
}

// DEV_UPSTREAM is honoured only when it points at this machine, so a deploy
// from a shell that happens to have TQ_DEV_UPSTREAM set can't send keys elsewhere.
const isLocal = (url: string) => {
  try {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
};
const devUpstream = (env: Env) => (env.DEV_UPSTREAM && isLocal(env.DEV_UPSTREAM) ? env.DEV_UPSTREAM : undefined);

const jevFor = (env: Env) => {
  const dev = devUpstream(env);
  return new TypeSafeJev(env.JEV_API_KEY, undefined, dev ? `${dev}/jev` : undefined);
};

const DEV_SESSION_SECRET = "local dev only, not a secret, 32+ chars";

const openrouterBase = (env: Env) => {
  const dev = devUpstream(env);
  return dev ? `${dev}/openrouter` : undefined;
};

let sealer: { id: string; sealer: Promise<Sealer> } | undefined;
// Sign-in is off (auth routes answer 503) without a usable secret; the rest of the API carries on.
async function authFor(env: Env, req: Request): Promise<AuthDeps | undefined> {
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
  private caps = new Caps();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.caps.restore(await ctx.storage.get<CapsSnapshot>("caps"));
    });
  }

  private async save<T>(result: T): Promise<T> {
    await this.ctx.storage.put("caps", this.caps.snapshot());
    return result;
  }

  status(visitor: string) {
    return this.caps.status(visitor);
  }
  claimGame(visitor: string) {
    return this.save(this.caps.claimGame(visitor));
  }
  useJudge(visitor: string) {
    return this.save(this.caps.useJudge(visitor));
  }
  useReport(visitor: string) {
    return this.save(this.caps.useReport(visitor));
  }
  budgetLeft() {
    return this.caps.budgetLeft();
  }
  async addCost(dollars: number) {
    this.caps.addCost(dollars);
    await this.save(undefined);
  }
}

// Which key pays for a game's model calls: the site's key for free games
// (charged to the daily budget), or the player's own. Null when the player's
// key should be there but isn't (the object was restarted and lost it).
function depsFor(env: Env, config: GameConfig, userKey: string | undefined): RunDeps | null {
  if (config.payer.kind === "user" && !userKey) return null;
  const chat = new OpenRouterClient({
    apiKey: config.payer.kind === "user" ? userKey : env.OPENROUTER_API_KEY,
    baseUrl: openrouterBase(env),
    headers: { "X-Title": "Twenty Questions" },
    // Ride out a provider blip; past this the game pauses with a Retry.
    patienceMs: 120_000,
  });
  const budget = config.payer.kind === "free" ? env.CAPS.getByName("global") : undefined;
  return { chat, jev: jevFor(env), budget, callsPerSide: DEFAULT_LIMITS.callsPerGame, notes: true, recap: true };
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

  async alarm() {
    const handoff = this.handoff;
    try {
      const again = await this.game.run((config) => depsFor(this.env, config, this.key));
      if (again !== undefined && handoff === this.handoff) await this.ctx.storage.setAlarm(again);
    } finally {
      if (handoff === this.handoff) this.key = undefined;
    }
  }

  access(owner?: string) {
    return this.game.access(owner);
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

async function api(req: Request, env: Env): Promise<Response> {
  const caps = env.CAPS.getByName("global");
  const visitor = req.headers.get("CF-Connecting-IP") ?? "local";
  try {
    return await handleApi(req, visitor, {
      caps,
      jev: jevFor(env),
      auth: await authFor(env, req),
      stats: (title) => archiveFor(env).stats(title),
      site: { stats: () => archiveFor(env).siteStats(), stumped: (before) => archiveFor(env).stumped(before) },
      debug: archiveFor(env),
      feedback: {
        source: async (id) => (await env.GAMES.getByName(id).reportSource()) ?? (await archiveFor(env).reportSource(id)),
        add: (r) => archiveFor(env).addFeedback(r),
      },
      debugOwners: (env.DEBUG_OWNERS ?? "").split(",").map((s) => s.trim()).filter((s) => /^[\w-]{43}$/.test(s)),
      games: {
        start: (config, key) => env.GAMES.getByName(config.id).start(config, key),
        resume: (id, key, owner) => env.GAMES.getByName(id).resume(key, owner),
        events: (id, r) => env.GAMES.getByName(id).fetch(r),
        access: (id, owner) => env.GAMES.getByName(id).access(owner),
        finished: (id) => archiveFor(env).result(id),
      },
    });
  } catch (e) {
    // Only the error's name: a message could carry request details.
    console.error("api error", (e as Error).name);
    return Response.json({ error: "internal" }, { status: 500 });
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (!path.startsWith("/api/")) return env.ASSETS.fetch(req);
    // Stats are the same for everyone: serve them from the edge cache for a minute.
    const cacheable = req.method === "GET" && (path === "/api/stats" || path === "/api/stats/site" || path === "/api/stats/stumped");
    if (cacheable) {
      const hit = await caches.default.match(req);
      if (hit) return hit;
    }
    const res = await api(req, env);
    if (cacheable && res.ok) ctx.waitUntil(caches.default.put(req, res.clone()));
    return res;
  },
} satisfies ExportedHandler<Env>;
