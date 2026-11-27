import { DurableObject } from "cloudflare:workers";
import { TypeSafeJev } from "../engine/jev";
import { Caps, type CapsSnapshot } from "../relay/caps";
import { handleApi } from "../relay/handler";

interface Env {
  ASSETS: Fetcher;
  CAPS: DurableObjectNamespace<CapsStore>;
  OPENROUTER_API_KEY: string;
  JEV_API_KEY: string;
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
  startGame(visitor: string) {
    return this.save(this.caps.startGame(visitor));
  }
  useCall(token: string) {
    return this.save(this.caps.useCall(token));
  }
  useJudge(visitor: string) {
    return this.save(this.caps.useJudge(visitor));
  }
  async addCost(dollars: number) {
    this.caps.addCost(dollars);
    await this.save(undefined);
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (!new URL(req.url).pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    const caps = env.CAPS.getByName("global");
    const visitor = req.headers.get("CF-Connecting-IP") ?? "local";
    try {
      return await handleApi(req, visitor, { caps, jev: new TypeSafeJev(env.JEV_API_KEY), openrouterKey: env.OPENROUTER_API_KEY });
    } catch (e) {
      return Response.json({ error: (e as Error).message }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
