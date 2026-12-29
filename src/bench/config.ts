import { join } from "node:path";
import type { ReasoningEffort } from "../engine/chat";
import { type EffortSchedule, formatEffortSchedule, parseEffortSchedule } from "../engine/guesser";
import type { RouteTable } from "../engine/router";
import { formatGuesserKey, parseGuesserSpec } from "../engine/scoring";

export const ROOT = join(import.meta.dirname, "../..");
export const SEASON = "season-4";

export const ANSWERER = "anthropic/claude-opus-5.5@low";

export const EFFORT_EXPERIMENT_DEFAULT_MODEL = "google/gemini-4-neon";
export const EFFORT_EXPERIMENT_DEFAULT_SCHEDULE = "medium>high@10";
export const EFFORT_EXPERIMENT_ARMS = [
  `${EFFORT_EXPERIMENT_DEFAULT_MODEL}@medium`,
  `${EFFORT_EXPERIMENT_DEFAULT_MODEL}@high`,
  `${EFFORT_EXPERIMENT_DEFAULT_MODEL}@${EFFORT_EXPERIMENT_DEFAULT_SCHEDULE}`,
] as const;

export interface BenchGuesserSpec {
  model: string;
  effort?: ReasoningEffort;
  effortSchedule?: EffortSchedule;
}

// Bench-only guesser spec parser: accepts bare models, fixed `model@effort`,
// and turn-based schedules like `google/gemini-4-neon@medium>high@10`.
export function parseBenchGuesserSpec(spec: string): BenchGuesserSpec {
  const trimmed = spec.trim();
  if (!trimmed) throw new Error("guesser spec cannot be empty");
  const at = trimmed.indexOf("@");
  if (at !== -1) {
    const model = trimmed.slice(0, at);
    const suffix = trimmed.slice(at + 1);
    if (!model) throw new Error(`invalid guesser spec "${spec}": missing model before "@"`);
    if (suffix.includes(">")) {
      return { model, effortSchedule: parseEffortSchedule(suffix) };
    }
  }
  return parseGuesserSpec(trimmed);
}

export function formatBenchGuesserSpec(spec: BenchGuesserSpec): string {
  return formatGuesserKey(
    spec.model,
    spec.effort,
    spec.effortSchedule ? formatEffortSchedule(spec.effortSchedule) : undefined,
  );
}

export const GUESSERS = [
  "anthropic/claude-fable-5.2@medium",
  "anthropic/claude-opus-5.5@low",
  "anthropic/claude-opus-5.5@medium",
  "anthropic/claude-opus-5.5@high",
  "anthropic/claude-sonnet-5.5@high",
  "anthropic/claude-haiku-5.5@low",
  "openai/gpt-6.3-astra@low",
  "openai/gpt-6.3-astra@medium",
  "openai/gpt-6.2-astra@medium",
  "openai/gpt-6.2-sol@low",
  "openai/gpt-6.2-sol@medium",
  "openai/gpt-6.2-sol@high",
  "openai/gpt-6.1-terra@high",
  "openai/gpt-6-luna@high",
  "google/gemini-4-neon@low",
  "google/gemini-4-neon@medium",
  "google/gemini-4-neon@high",
  "google/gemini-4-hydrogen@high",
  "x-ai/grok-4.7@high",
  "meta/muse-wonder@high",
  "meta/muse-ember@high",
  "qwen/qwen4-max@high",
  "z-ai/glm-5.4@high",
  "deepseek/deepseek-v4.1-flash-1017@high",
  "thinkingmachines/inkling@low",
  "thinkingmachines/inkling@medium",
  "thinkingmachines/inkling@high",
  "thinkingmachines/inkling@xhigh",
  "thinkingmachines/inkling-2-small@low",
  "thinkingmachines/inkling-2-small@medium",
  "thinkingmachines/inkling-2-small@high",
  "thinkingmachines/inkling-2-small@xhigh",
  "thinkingmachines/inkling-2-mini@low",
  "thinkingmachines/inkling-2-mini@medium",
  "thinkingmachines/inkling-2-mini@high",
  "thinkingmachines/inkling-2-mini@xhigh",
] as const;

// Everything goes through OpenRouter (BYOK covers OpenAI/Anthropic/Google); use --route for direct clients.
export const BENCH_ROUTES: RouteTable = { "*": "openrouter" };

export const paths = {
  publicTargets: join(ROOT, "benchmark/targets.json"),
  privateTargets: join(ROOT, "private/targets.json"),
  articles: (isPrivate: boolean) => join(ROOT, isPrivate ? "private/articles" : "benchmark/articles"),
  results: (isPrivate: boolean, run: string, season: string = SEASON) => join(ROOT, isPrivate ? "private/results" : "results", season, run),
  webData: join(ROOT, "web/public/data"),
  suites: join(ROOT, "suites"),
};
