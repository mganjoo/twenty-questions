import { AnthropicClient } from "../engine/anthropic";
import { type ChatClient, SubrequestBudgetError } from "../engine/chat";
import { GoogleClient } from "../engine/google";
import { TypeSafeJev } from "../engine/jev";
import { FREE_ROUTES, type Provider } from "../engine/models";
import { OpenAIClient } from "../engine/openai";
import { OpenRouterClient } from "../engine/openrouter";
import { type RouteTable, RoutingChatClient } from "../engine/router";
import { DEFAULT_LIMITS } from "../relay/caps";
import type { Budget, GameConfig, RunDeps } from "./runner";

export interface WorkerDepsEnv {
  OPENROUTER_API_KEY?: string;
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  GEMINI_API_KEY?: string;
  JEV_API_KEY: string;
  DEV_UPSTREAM?: string;
  CAPS: { getByName(name: string): Budget };
}

// DEV_UPSTREAM is honoured only when it points at this machine, so a deploy
// from a shell that happens to have TQ_DEV_UPSTREAM set can't send keys elsewhere.
export const isLocal = (url: string) => {
  try {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
};

export const devUpstream = (env: { DEV_UPSTREAM?: string }) =>
  env.DEV_UPSTREAM && isLocal(env.DEV_UPSTREAM) ? env.DEV_UPSTREAM.replace(/\/+$/, "") : undefined;

export const jevFor = (env: { JEV_API_KEY: string; DEV_UPSTREAM?: string }, fetchFn?: typeof fetch) => {
  const dev = devUpstream(env);
  return new TypeSafeJev(env.JEV_API_KEY, fetchFn, dev ? `${dev}/jev` : undefined);
};

// Cloudflare Workers Free allows 50 external subrequests per invocation.
// Capping external fetches per alarm invocation at 40 leaves room for D1/DO
// bindings and lets the runner yield cleanly instead of tripping model outages.
export const MAX_STEP_FETCHES = 40;

export function budgetedFetch(inner: typeof fetch, limit = MAX_STEP_FETCHES): typeof fetch {
  let count = 0;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (++count > limit) throw new SubrequestBudgetError(limit);
    return inner(input, init);
  }) as typeof fetch;
}

// Builds the model clients and budget tracker for a game using the site's keys
// (routed via FREE_ROUTES and charged to the daily per-model budgets).
export function depsFor(
  env: WorkerDepsEnv,
  config: GameConfig,
  opts: { routes?: RouteTable; fetch?: typeof fetch; maxFetches?: number } = {},
): RunDeps {
  const dev = devUpstream(env);
  const isHuman = config.mode === "human";
  const rawFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const maxFetches = opts.maxFetches ?? MAX_STEP_FETCHES;
  const fetchFn = Number.isFinite(maxFetches) ? budgetedFetch(rawFetch, maxFetches) : rawFetch;

  const clients: Partial<Record<Provider, ChatClient>> = {};
  if (env.OPENROUTER_API_KEY) {
    clients.openrouter = new OpenRouterClient({
      apiKey: env.OPENROUTER_API_KEY,
      baseUrl: dev ? `${dev}/openrouter` : undefined,
      headers: { "X-Title": "Twenty Questions" },
      // Ride out a provider blip; past this the game pauses with a Retry.
      patienceMs: 120_000,
      fetch: fetchFn,
    });
  }
  if (env.OPENAI_API_KEY) {
    clients.openai = new OpenAIClient({
      apiKey: env.OPENAI_API_KEY,
      baseUrl: dev ? `${dev}/openai` : undefined,
      patienceMs: 120_000,
      fetch: fetchFn,
    });
  }
  if (env.ANTHROPIC_API_KEY) {
    clients.anthropic = new AnthropicClient({
      apiKey: env.ANTHROPIC_API_KEY,
      baseUrl: dev ? `${dev}/anthropic` : undefined,
      patienceMs: 120_000,
      fetch: fetchFn,
    });
  }
  if (env.GEMINI_API_KEY) {
    clients.google = new GoogleClient({
      apiKey: env.GEMINI_API_KEY,
      baseUrl: dev ? `${dev}/google` : undefined,
      patienceMs: 120_000,
      fetch: fetchFn,
    });
  }
  const chat = new RoutingChatClient(opts.routes ?? FREE_ROUTES, clients);
  chat.assertReady(isHuman ? [config.answerer] : [config.guesser, config.answerer]);
  const budget = env.CAPS.getByName("global");
  // Only models this deploy can actually reach are worth falling back to.
  const routable = (tiers: readonly string[]) =>
    tiers.filter((m) => {
      try {
        chat.assertReady([m]);
        return true;
      } catch {
        return false;
      }
    });
  const fallback = { guesser: routable(DEFAULT_LIMITS.guesserTiers), answerer: routable(DEFAULT_LIMITS.answererTiers) };
  return { chat, jev: jevFor(env, fetchFn), budget, callsPerSide: DEFAULT_LIMITS.callsPerGame, recap: !isHuman, fallback };
}
