import { join } from "node:path";
import type { RouteTable } from "../engine/router";

export const ROOT = join(import.meta.dirname, "../..");
export const SEASON = "season-2";

export const ANSWERER = "google/gemini-3.8-flash";

export const GUESSERS = [
  "anthropic/claude-opus-5.5",
  "anthropic/claude-haiku-5.5",
  "openai/gpt-5.6-sol",
  "openai/gpt-5.6-luna",
  "google/gemini-4-hydrogen",
  "google/gemini-4-neon",
  "google/gemini-3.8-flash",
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
