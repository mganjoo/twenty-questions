import type { RouteTable } from "./router";

export type Provider = "openrouter" | "openai" | "anthropic";

export interface ModelPricing {
  inputPerM: number;
  cachedInputPerM: number;
  cacheWritePerM?: number;
  outputPerM: number;
  flexMultiplier?: number;
}

export interface DirectSpec {
  provider: "openai" | "anthropic";
  model: string;
  pricing: ModelPricing;
}

export interface ModelEntry {
  readonly id: string;
  readonly name: string;
  readonly direct?: DirectSpec;
}

// Static direct-provider list prices (USD per 1M tokens), verified 2026-12-02
// from official OpenAI API pricing (standard + 0.5x flex service tier) and
// Anthropic Claude Platform pricing (<=100K prompt tier, 5-min ephemeral cache
// writes at 1.25x input).
export const MODELS = [
  { id: "google/gemini-3.8-flash", name: "Gemini 3.8 Flash" },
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
  { id: "google/gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
  { id: "google/gemini-4-neon", name: "Gemini 4 Neon" },
] as const satisfies readonly ModelEntry[];

export interface Pair {
  guesser: string;
  answerer: string;
}

// The only pair the site's key pays for.
export const FREE_PAIR: Pair = { guesser: "google/gemini-4-hydrogen", answerer: "google/gemini-3.8-flash" };

// Default provider routing for free site games; explicit and never inferred from env keys.
export const FREE_ROUTES: RouteTable = { "*": "openrouter" };

export const isModel = (id: unknown): id is string => MODELS.some((m) => m.id === id);
export const isFreePair = (p: Pair) => p.guesser === FREE_PAIR.guesser && p.answerer === FREE_PAIR.answerer;

export function directSpecFor(id: string): DirectSpec | undefined {
  const entry: ModelEntry | undefined = MODELS.find((m) => m.id === id);
  return entry?.direct;
}

export interface TokenCounts {
  // Uncached input tokens only (excluding `cachedInput` and `cacheWrite`).
  // OpenAI's `input_tokens` includes `cached_tokens`, so OpenAI callers must
  // subtract `cached_tokens` before passing `input`. Anthropic's `input_tokens`
  // already excludes cache read and cache creation tokens.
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

// Writes the short article notes beside answers on the site (src/engine/notes.ts). Not a player.
export const NOTE_MODEL = "google/gemini-3.8-flash"; // Flash Lite copied earlier notes instead of returning nothing
