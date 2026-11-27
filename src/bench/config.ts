import { join } from "node:path";

export const ROOT = join(import.meta.dirname, "../..");
export const SEASON = "season-1";

export const ANSWERER = "anthropic/claude-opus-5.5";

export const GUESSERS = [
  "anthropic/claude-opus-5.5",
  "anthropic/claude-haiku-5.5",
  "openai/gpt-5.6-sol",
  "openai/gpt-5.6-luna",
  "google/gemini-4-hydrogen",
  "google/gemini-4-neon",
  "google/gemini-3.8-flash",
] as const;

const PROVIDERS: Record<string, string> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "google-ai-studio",
};

export function providerFor(model: string) {
  const slug = PROVIDERS[model.split("/")[0]!];
  return slug ? { order: [slug], allow_fallbacks: false } : undefined;
}

export const paths = {
  publicTargets: join(ROOT, "benchmark/targets.json"),
  privateTargets: join(ROOT, "private/targets.json"),
  articles: (isPrivate: boolean) => join(ROOT, isPrivate ? "private/articles" : "benchmark/articles"),
  results: (isPrivate: boolean, run: string) => join(ROOT, isPrivate ? "private/results" : "results", SEASON, run),
  webData: join(ROOT, "web/public/data"),
};
