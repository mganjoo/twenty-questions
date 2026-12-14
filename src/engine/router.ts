import { type ChatClient, type ChatRequest, type ChatResponse, InfraError, type RetryInfo, buildCallTelemetry } from "./chat";
import { type ModelPricing, type Provider, directSpecFor } from "./models";

export type RouteTable = Record<string, Provider>;

const PROVIDERS = new Set<Provider>(["openrouter", "openai", "anthropic", "google"]);
const isProvider = (v: string): v is Provider => PROVIDERS.has(v as Provider);

function hasValidPricing(p: ModelPricing): boolean {
  const nonNeg = (n: number) => Number.isFinite(n) && n >= 0;
  return (
    nonNeg(p.inputPerM) &&
    nonNeg(p.cachedInputPerM) &&
    nonNeg(p.outputPerM) &&
    (p.cacheWritePerM === undefined || nonNeg(p.cacheWritePerM)) &&
    (p.flexMultiplier === undefined || (Number.isFinite(p.flexMultiplier) && p.flexMultiplier > 0))
  );
}

// Explicit lookup order: exact model ID -> vendor prefix -> "*". Never guesses.
export function resolveProvider(model: string, routes: RouteTable): Provider {
  const vendor = model.includes("/") ? model.split("/")[0]! : undefined;
  const hit =
    (Object.hasOwn(routes, model) ? routes[model] : undefined) ??
    (vendor && Object.hasOwn(routes, vendor) ? routes[vendor] : undefined) ??
    (Object.hasOwn(routes, "*") ? routes["*"] : undefined);
  if (!hit) throw new Error(`no route configured for model "${model}"`);
  if (!isProvider(hit)) throw new Error(`unknown provider "${hit}" configured for model "${model}"`);
  return hit;
}

// Bare provider ("openrouter") replaces `base` with `{ "*": provider }`.
// Comma-separated `key=provider` pairs merge over `base`.
export function parseRouteOverrides(raw: string, base: RouteTable): RouteTable {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("empty route override");
  if (!trimmed.includes("=") && !trimmed.includes(",")) {
    if (!isProvider(trimmed)) {
      throw new Error(`unknown provider "${trimmed}" (expected ${[...PROVIDERS].join(", ")})`);
    }
    return { "*": trimmed };
  }
  const out: RouteTable = { ...base };
  for (const part of trimmed.split(",")) {
    const entry = part.trim();
    if (!entry) throw new Error(`malformed route override "${raw}": empty entry`);
    const eq = entry.indexOf("=");
    if (eq <= 0 || eq === entry.length - 1 || entry.indexOf("=", eq + 1) !== -1) {
      throw new Error(`malformed route entry "${entry}": expected key=provider`);
    }
    const key = entry.slice(0, eq).trim();
    const val = entry.slice(eq + 1).trim();
    if (!key) throw new Error(`malformed route entry "${entry}": empty key`);
    if (!isProvider(val)) {
      throw new Error(`unknown provider "${val}" in route "${entry}" (expected ${[...PROVIDERS].join(", ")})`);
    }
    out[key] = val;
  }
  return out;
}

export class RoutingChatClient implements ChatClient {
  constructor(
    private readonly routes: RouteTable,
    private readonly clients: Partial<Record<Provider, ChatClient>>,
  ) {}

  assertReady(models: string[]): void {
    for (const model of models) {
      const provider = resolveProvider(model, this.routes);
      if (!this.clients[provider]) {
        throw new Error(`model "${model}" is routed to "${provider}", but no "${provider}" client is configured`);
      }
      if (provider === "openai" || provider === "anthropic" || provider === "google") {
        const spec = directSpecFor(model);
        if (!spec) {
          throw new Error(`model "${model}" is routed to "${provider}", but has no direct model spec`);
        }
        if (spec.provider !== provider) {
          throw new Error(`model "${model}" is routed to "${provider}", but its direct spec targets "${spec.provider}"`);
        }
        if (!hasValidPricing(spec.pricing)) {
          throw new Error(`model "${model}" has invalid pricing for "${provider}"`);
        }
      }
    }
  }

  chat(req: ChatRequest, signal?: AbortSignal, onRetry?: (r: RetryInfo) => void): Promise<ChatResponse> {
    let provider: Provider;
    try {
      provider = resolveProvider(req.model, this.routes);
    } catch (e) {
      throw new InfraError((e as Error).message);
    }
    const client = this.clients[provider];
    if (!client) {
      throw new InfraError(`model "${req.model}" is routed to "${provider}", but no "${provider}" client is configured`);
    }
    const startedAt = Date.now();
    return client.chat(req, signal, onRetry).then((res) =>
      res.telemetry
        ? res
        : {
            ...res,
            telemetry: buildCallTelemetry(res.usage, res.message, {
              latencyMs: Date.now() - startedAt,
              attempts: 1,
            }),
          },
    );
  }
}
