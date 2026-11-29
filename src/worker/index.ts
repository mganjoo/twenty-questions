import { DurableObject } from "cloudflare:workers";
import { TypeSafeJev } from "../engine/jev";
import { OpenRouterClient } from "../engine/openrouter";
import { Caps, DEFAULT_LIMITS, type CapsSnapshot } from "../relay/caps";
import { handleApi } from "../relay/handler";
import { GameRun, type GameConfig, type RunDeps, type RunnerStore } from "../server/runner";

interface Env {
  ASSETS: Fetcher;
  CAPS: DurableObjectNamespace<CapsStore>;
  GAMES: DurableObjectNamespace<GameRunner>;
  OPENROUTER_API_KEY: string;
  JEV_API_KEY: string;
  // Local dev only: base URL of a fake OpenRouter (<base>/openrouter) and Jev (<base>/jev).
  DEV_UPSTREAM?: string;
}

const jevFor = (env: Env) =>
  new TypeSafeJev(env.JEV_API_KEY, undefined, env.DEV_UPSTREAM ? `${env.DEV_UPSTREAM}/jev` : undefined);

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
  startGame(visitor: string) {
    return this.save(this.caps.startGame(visitor));
  }
  claimGame(visitor: string) {
    return this.save(this.caps.claimGame(visitor));
  }
  useCall(token: string) {
    return this.save(this.caps.useCall(token));
  }
  useJudge(visitor: string) {
    return this.save(this.caps.useJudge(visitor));
  }
  budgetLeft() {
    return this.caps.budgetLeft();
  }
  async addCost(dollars: number) {
    this.caps.addCost(dollars);
    await this.save(undefined);
  }
}

// Which key pays for a game's model calls. Every game is a free game on the
// server key for now; 0008 adds the player's own key.
function depsFor(env: Env, config: GameConfig): RunDeps {
  const chat = new OpenRouterClient({
    apiKey: env.OPENROUTER_API_KEY,
    baseUrl: env.DEV_UPSTREAM ? `${env.DEV_UPSTREAM}/openrouter` : undefined,
    headers: { "X-Title": "Twenty Questions" },
  });
  const budget = config.payer.kind === "free" ? env.CAPS.getByName("global") : undefined;
  return { chat, jev: jevFor(env), budget, callsPerSide: DEFAULT_LIMITS.callsPerGame };
}

export class GameRunner extends DurableObject<Env> {
  private readonly game: GameRun;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const s = ctx.storage;
    const store: RunnerStore = {
      get: (k) => s.get(k),
      put: (k, v) => s.put(k, v),
      list: (prefix) => s.list({ prefix }),
    };
    this.game = new GameRun(store);
  }

  async start(config: GameConfig) {
    await this.game.init(config);
    await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm() {
    await this.game.run((config) => depsFor(this.env, config));
  }

  async fetch(req: Request): Promise<Response> {
    const after = Number(req.headers.get("Last-Event-ID") ?? new URL(req.url).searchParams.get("after") ?? -1);
    const res = await this.game.stream(Number.isFinite(after) ? after : -1);
    return res ?? Response.json({ error: "not_found", message: "No such game." }, { status: 404 });
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (!new URL(req.url).pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    const caps = env.CAPS.getByName("global");
    const visitor = req.headers.get("CF-Connecting-IP") ?? "local";
    try {
      return await handleApi(req, visitor, {
        caps,
        jev: jevFor(env),
        openrouterKey: env.OPENROUTER_API_KEY,
        games: {
          start: (config) => env.GAMES.getByName(config.id).start(config),
          events: (id, r) => env.GAMES.getByName(id).fetch(r),
        },
      });
    } catch (e) {
      return Response.json({ error: (e as Error).message }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
