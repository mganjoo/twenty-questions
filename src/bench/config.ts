import { join } from "node:path";
import type { RouteTable } from "../engine/router";

export const ROOT = join(import.meta.dirname, "../..");
export const SEASON = "season-3";

export const ANSWERER = "google/gemini-3.8-flash";

export const GUESSERS = [
  "anthropic/claude-fable-5.2@medium",
  "anthropic/claude-opus-5.5@low",
  "anthropic/claude-opus-5.5@high",
  "anthropic/claude-sonnet-5.5@high",
  "anthropic/claude-haiku-5.5@low",
  "openai/gpt-6.2-astra@medium",
  "openai/gpt-6.2-sol@low",
  "openai/gpt-6.2-sol@high",
  "openai/gpt-6.1-terra@high",
  "openai/gpt-6-luna@high",
  "google/gemini-4-neon@low",
  "google/gemini-4-neon@high",
  "google/gemini-4-hydrogen@high",
  "google/gemini-3.8-flash@medium",
  "x-ai/grok-4.7@high",
  "meta/muse-wonder@high",
  "meta/muse-ember@high",
  "qwen/qwen4-max@high",
  "z-ai/glm-5.4@high",
  "deepseek/deepseek-v4.1-flash-1017@high",
] as const;

// Everything goes through OpenRouter (BYOK covers OpenAI/Anthropic/Google); use --route for direct clients.
export const BENCH_ROUTES: RouteTable = { "*": "openrouter" };

export const paths = {
  publicTargets: join(ROOT, "benchmark/targets.json"),
  privateTargets: join(ROOT, "private/targets.json"),
  articles: (isPrivate: boolean) => join(ROOT, isPrivate ? "private/articles" : "benchmark/articles"),
  results: (isPrivate: boolean, run: string) => join(ROOT, isPrivate ? "private/results" : "results", SEASON, run),
  webData: join(ROOT, "web/public/data"),
};
