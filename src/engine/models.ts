import type { ReasoningEffort } from "./chat";
import type { RouteTable } from "./router";

export type Provider = "openrouter" | "openai" | "anthropic" | "google";

export interface ModelPricing {
  inputPerM: number;
  cachedInputPerM: number;
  cacheWritePerM?: number;
  outputPerM: number;
  flexMultiplier?: number;
}

export interface DirectSpec {
  provider: "openai" | "anthropic" | "google";
  model: string;
  pricing: ModelPricing;
}

export interface ModelEntry {
  readonly id: string;
  readonly name: string;
  readonly direct?: DirectSpec;
}

// Static direct-provider list prices (USD per 1M tokens), verified 2026-12-02
// from official OpenAI API pricing (standard + 0.5x flex service tier),
// Anthropic Claude Platform pricing (<=100K prompt tier, 5-min ephemeral cache
// writes at 1.25x input), and Google AI / Gemini API paid-tier pricing (global
// endpoints; thinking tokens billed at output rate; Gemini 3.8 Flash uses
// introductory rates through 2026-12-31, scheduled to double on 2027-01-01;
// Gemini 4 implicit cache reads at 95% off).
export const MODELS = [
  {
    id: "google/gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
    direct: {
      provider: "google",
      model: "gemini-3.8-flash",
      pricing: { inputPerM: 0.75, cachedInputPerM: 0.075, outputPerM: 3.75 },
    },
  },
  {
    id: "anthropic/claude-opus-5.5",
    name: "Claude Opus 5.5",
    direct: {
      provider: "anthropic",
      model: "claude-opus-5-5",
      pricing: { inputPerM: 4, cachedInputPerM: 0.2, cacheWritePerM: 5, outputPerM: 20 },
    },
  },
  {
    id: "anthropic/claude-haiku-5.5",
    name: "Claude Haiku 5.5",
    direct: {
      provider: "anthropic",
      model: "claude-haiku-5-5",
      pricing: { inputPerM: 0.1, cachedInputPerM: 0.01, cacheWritePerM: 0.125, outputPerM: 0.5 },
    },
  },
  {
    id: "openai/gpt-5.6-sol",
    name: "GPT-5.6 Sol",
    direct: {
      provider: "openai",
      model: "gpt-5.6-sol",
      pricing: { inputPerM: 4, cachedInputPerM: 0.4, outputPerM: 20, flexMultiplier: 0.5 },
    },
  },
  {
    id: "openai/gpt-5.6-luna",
    name: "GPT-5.6 Luna",
    direct: {
      provider: "openai",
      model: "gpt-5.6-luna",
      pricing: { inputPerM: 0.2, cachedInputPerM: 0.02, outputPerM: 1.2, flexMultiplier: 0.5 },
    },
  },
  {
    id: "google/gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    direct: {
      provider: "google",
      model: "gemini-4-hydrogen",
      pricing: { inputPerM: 1.5, cachedInputPerM: 0.075, outputPerM: 7.5 },
    },
  },
  {
    id: "google/gemini-4-neon",
    name: "Gemini 4 Neon",
    direct: {
      provider: "google",
      model: "gemini-4-neon",
      pricing: { inputPerM: 3, cachedInputPerM: 0.15, outputPerM: 15 },
    },
  },
] as const satisfies readonly ModelEntry[];

// Display names for benchmark-only models (kept out of MODELS so the Play dropdown stays curated).
export const BENCH_MODEL_NAMES: Record<string, string> = {
  "anthropic/claude-fable-5.2": "Claude Fable 5.2",
  "anthropic/claude-sonnet-5.5": "Claude Sonnet 5.5",
  "openai/gpt-6.3-astra": "GPT-6.3 Astra",
  "openai/gpt-6.2-astra": "GPT-6.2 Astra",
  "openai/gpt-6.2-sol": "GPT-6.2 Sol",
  "openai/gpt-6.1-terra": "GPT-6.1 Terra",
  "openai/gpt-6-luna": "GPT-6 Luna",
  "x-ai/grok-4.7": "Grok 4.7",
  "meta/muse-wonder": "Muse Wonder",
  "meta/muse-ember": "Muse Ember",
  "qwen/qwen4-max": "Qwen4 Max",
  "z-ai/glm-5.4": "GLM-5.4",
  "deepseek/deepseek-v4.1-flash-1017": "DeepSeek V4.1 Flash",
  "thinkingmachines/inkling": "Inkling",
  "thinkingmachines/inkling-2-small": "Inkling 2 Small",
  "thinkingmachines/inkling-2-mini": "Inkling 2 Mini",
};

// Standard (non-flex) list prices (USD per 1M tokens), verified 2026-12-10 from
// OpenRouter's model catalog, used to normalize leaderboard cost comparisons across
// flex-discounted and standard-only models.
export const STANDARD_PRICING: Record<string, ModelPricing> = {
  "anthropic/claude-fable-5.2": { inputPerM: 8, cachedInputPerM: 0.2, outputPerM: 40 },
  "anthropic/claude-opus-5.5": { inputPerM: 4, cachedInputPerM: 0.2, outputPerM: 20 },
  "anthropic/claude-sonnet-5.5": { inputPerM: 2, cachedInputPerM: 0.1, outputPerM: 10 },
  "anthropic/claude-haiku-5.5": { inputPerM: 0.1, cachedInputPerM: 0.01, outputPerM: 0.5 },
  "openai/gpt-6.3-astra": { inputPerM: 8, cachedInputPerM: 0.4, outputPerM: 40 },
  "openai/gpt-6.2-astra": { inputPerM: 8, cachedInputPerM: 0.4, outputPerM: 40 },
  "openai/gpt-6.2-sol": { inputPerM: 2, cachedInputPerM: 0.1, outputPerM: 10 },
  "openai/gpt-6.1-terra": { inputPerM: 1, cachedInputPerM: 0.05, outputPerM: 5 },
  "openai/gpt-6-luna": { inputPerM: 0.1, cachedInputPerM: 0.01, outputPerM: 0.5 },
  "google/gemini-4-neon": { inputPerM: 3, cachedInputPerM: 0.15, outputPerM: 15 },
  "google/gemini-4-hydrogen": { inputPerM: 1.5, cachedInputPerM: 0.075, outputPerM: 7.5 },
  "google/gemini-3.8-flash": { inputPerM: 0.825, cachedInputPerM: 0.0825, outputPerM: 4.125 },
  "x-ai/grok-4.7": { inputPerM: 2, cachedInputPerM: 0.5, outputPerM: 6 },
  "meta/muse-wonder": { inputPerM: 4, cachedInputPerM: 0.2, outputPerM: 20 },
  "meta/muse-ember": { inputPerM: 0.1, cachedInputPerM: 0.004, outputPerM: 0.5 },
  "qwen/qwen4-max": { inputPerM: 1.425, cachedInputPerM: 0.07125, outputPerM: 4.275 },
  "z-ai/glm-5.4": { inputPerM: 1.4, cachedInputPerM: 0.26, outputPerM: 4.4 },
  "deepseek/deepseek-v4.1-flash-1017": { inputPerM: 0.045, cachedInputPerM: 0.0025, outputPerM: 0.25 },
  "thinkingmachines/inkling": { inputPerM: 1.2, cachedInputPerM: 0.27, outputPerM: 5 },
  "thinkingmachines/inkling-2-small": { inputPerM: 0.15, cachedInputPerM: 0.03, outputPerM: 0.5 },
  "thinkingmachines/inkling-2-mini": { inputPerM: 0.02475, cachedInputPerM: 0.01176, outputPerM: 0.099 },
};

export interface Pair {
  guesser: string;
  answerer: string;
}

// The only pair the site's key pays for.
export const FREE_PAIR: Pair = { guesser: "google/gemini-4-hydrogen", answerer: "google/gemini-4-hydrogen" };

// Automatic per-role model selection: plays free on the first model in preference
// order with daily budget remaining. Also recognized as a legacy stream sentinel.
export const AUTO_MODEL = "auto" as const;
export const AUTO_ANSWERER = AUTO_MODEL;

export const MODEL_DAILY_BUDGETS: Readonly<Record<string, number>> = {
  "anthropic/claude-haiku-5.5": 3,
  "google/gemini-4-hydrogen": 2,
  "anthropic/claude-opus-5.5": 5,
};

export const ANSWERER_TIERS = [
  "anthropic/claude-opus-5.5",
  "google/gemini-4-hydrogen",
  "anthropic/claude-haiku-5.5",
] as const;

// Live site answerer reasoning effort per model (omitted = provider default).
export const ANSWERER_EFFORTS: Readonly<Record<string, ReasoningEffort>> = {
  "anthropic/claude-opus-5.5": "low",
  "google/gemini-4-hydrogen": "low",
};

export const answererEffortFor = (model: string): ReasoningEffort | undefined =>
  Object.hasOwn(ANSWERER_EFFORTS, model) ? ANSWERER_EFFORTS[model] : undefined;

export const GUESSER_TIERS = [
  "google/gemini-4-hydrogen",
  "anthropic/claude-opus-5.5",
  "anthropic/claude-haiku-5.5",
] as const;

// Default provider routing for free site games; explicit and never inferred from env keys.
export const FREE_ROUTES: RouteTable = { "*": "openrouter" };

export const isModel = (id: unknown): id is string => MODELS.some((m) => m.id === id);
export const isFreePair = (p: Pair) => p.guesser === FREE_PAIR.guesser && p.answerer === FREE_PAIR.answerer;

export function directSpecFor(id: string): DirectSpec | undefined {
  const entry: ModelEntry | undefined = MODELS.find((m) => m.id === id);
  return entry?.direct;
}

export function standardPricingFor(id: string): ModelPricing | undefined {
  return Object.hasOwn(STANDARD_PRICING, id) ? STANDARD_PRICING[id] : directSpecFor(id)?.pricing;
}

export interface TokenCounts {
  // Uncached input tokens only (excluding `cachedInput` and `cacheWrite`).
  // OpenAI's `input_tokens` and Gemini's `promptTokenCount` include cached
  // tokens, so those callers must subtract cached tokens before passing `input`.
  // Anthropic's `input_tokens` already excludes cache read and cache creation tokens.
  input: number;
  cachedInput?: number;
  cacheWrite?: number;
  output: number;
  flex?: boolean;
}

export function calculateCost(pricing: ModelPricing, tokens: TokenCounts): number {
  const input = Math.max(0, tokens.input);
  const cachedInput = Math.max(0, tokens.cachedInput ?? 0);
  const cacheWrite = Math.max(0, tokens.cacheWrite ?? 0);
  const output = Math.max(0, tokens.output);
  const base =
    (input * pricing.inputPerM +
      cachedInput * pricing.cachedInputPerM +
      cacheWrite * (pricing.cacheWritePerM ?? pricing.inputPerM) +
      output * pricing.outputPerM) /
    1_000_000;
  const mult = tokens.flex ? (pricing.flexMultiplier ?? 1) : 1;
  return base * mult;
}
