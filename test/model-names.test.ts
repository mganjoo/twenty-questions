import { describe, expect, it } from "vitest";
import { ANSWERER, BENCH_ROUTES, GUESSERS, SEASON } from "../src/bench/config";
import { ANSWERER_EFFORTS, ANSWERER_TIERS, AUTO_ANSWERER, AUTO_MODEL, BENCH_MODEL_NAMES, FREE_ROUTES, GUESSER_TIERS, MODEL_DAILY_BUDGETS, MODELS, answererEffortFor, isModel } from "../src/engine/models";
import { parseGuesserSpec } from "../src/engine/scoring";
import type { Target } from "../src/engine/types";
import { modelName } from "../web/src/lib/clients";
import { shortModelName } from "../web/src/lib/frontier";

describe("Season 3 models and display names", () => {
  it("keeps MODELS unchanged at the exact 7 curated Play picker models", () => {
    expect(MODELS.map((m) => m.id)).toEqual([
      "google/gemini-3.8-flash",
      "anthropic/claude-opus-5.5",
      "anthropic/claude-haiku-5.5",
      "openai/gpt-5.6-sol",
      "openai/gpt-5.6-luna",
      "google/gemini-4-hydrogen",
      "google/gemini-4-neon",
    ]);

    for (const benchOnly of Object.keys(BENCH_MODEL_NAMES)) {
      expect(isModel(benchOnly)).toBe(false);
    }
  });

  it("resolves clean display names for all 20 benchmark models and falls back for unknown IDs", () => {
    const expected: Record<string, string> = {
      "anthropic/claude-fable-5.2": "Claude Fable 5.2",
      "anthropic/claude-opus-5.5": "Claude Opus 5.5",
      "anthropic/claude-sonnet-5.5": "Claude Sonnet 5.5",
      "anthropic/claude-haiku-5.5": "Claude Haiku 5.5",
      "openai/gpt-6.3-astra": "GPT-6.3 Astra",
      "openai/gpt-6.2-astra": "GPT-6.2 Astra",
      "openai/gpt-6.2-sol": "GPT-6.2 Sol",
      "openai/gpt-6.1-terra": "GPT-6.1 Terra",
      "openai/gpt-6-luna": "GPT-6 Luna",
      "google/gemini-4-neon": "Gemini 4 Neon",
      "google/gemini-4-hydrogen": "Gemini 4 Hydrogen",
      "google/gemini-3.8-flash": "Gemini 3.8 Flash",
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

    const bareSeason3 = [...new Set(GUESSERS.map((g) => parseGuesserSpec(g).model))];
    expect(bareSeason3).toHaveLength(20);

    for (const id of bareSeason3) {
      expect(modelName(id)).toBe(expected[id]);
    }
    expect(modelName("openai/gpt-5.6-sol")).toBe("GPT-5.6 Sol");
    expect(modelName("openai/gpt-5.6-luna")).toBe("GPT-5.6 Luna");
    expect(modelName("human")).toBe("You");
    expect(modelName(AUTO_ANSWERER)).toBe("Auto");
    expect(AUTO_ANSWERER).toBe(AUTO_MODEL);
    expect(isModel(AUTO_ANSWERER)).toBe(false);
    expect(MODEL_DAILY_BUDGETS).toEqual({
      "anthropic/claude-haiku-5.5": 3,
      "google/gemini-4-hydrogen": 2,
      "anthropic/claude-opus-5.5": 5,
    });
    expect(ANSWERER_TIERS).toEqual(["anthropic/claude-opus-5.5", "google/gemini-4-hydrogen", "anthropic/claude-haiku-5.5"]);
    expect(ANSWERER_EFFORTS).toEqual({
      "anthropic/claude-opus-5.5": "low",
      "google/gemini-4-hydrogen": "low",
    });
    expect(answererEffortFor("anthropic/claude-opus-5.5")).toBe("low");
    expect(answererEffortFor("google/gemini-4-hydrogen")).toBe("low");
    expect(answererEffortFor("anthropic/claude-haiku-5.5")).toBeUndefined();
    expect(answererEffortFor("toString")).toBeUndefined();
    expect(GUESSER_TIERS).toEqual(["google/gemini-4-hydrogen", "anthropic/claude-opus-5.5", "anthropic/claude-haiku-5.5"]);
    expect(FREE_ROUTES).toEqual({ "*": "openrouter" });
    expect(modelName("vendor/unknown-model")).toBe("unknown-model");
    expect(modelName("toString")).toBe("toString");
  });

  it("shortens existing and Season 4 display names cleanly without version collisions", () => {
    expect(shortModelName("Gemini 4 Neon")).toBe("Neon");
    expect(shortModelName("Gemini 4 Hydrogen")).toBe("Hydrogen");
    expect(shortModelName("Gemini 3.8 Flash")).toBe("Flash");
    expect(shortModelName("GPT-5.6 Sol")).toBe("Sol 5.6");
    expect(shortModelName("Claude Haiku 5.5")).toBe("Haiku 5.5");

    expect(shortModelName("Claude Fable 5.2")).toBe("Fable 5.2");
    expect(shortModelName("Claude Sonnet 5.5")).toBe("Sonnet 5.5");
    expect(shortModelName("GPT-6.2 Astra")).toBe("Astra 6.2");
    expect(shortModelName("GPT-6.3 Astra")).toBe("Astra 6.3");
    expect(shortModelName("GPT-6.2 Astra")).not.toBe(shortModelName("GPT-6.3 Astra"));
    expect(shortModelName("GPT-6.2 Sol")).toBe("Sol 6.2");
    expect(shortModelName("GPT-6.1 Terra")).toBe("Terra 6.1");
    expect(shortModelName("GPT-6 Luna")).toBe("Luna 6");
    expect(shortModelName("Grok 4.7")).toBe("Grok 4.7");
    expect(shortModelName("Muse Wonder")).toBe("Muse Wonder");
    expect(shortModelName("Muse Ember")).toBe("Muse Ember");
    expect(shortModelName("Qwen4 Max")).toBe("Qwen4 Max");
    expect(shortModelName("GLM-5.4")).toBe("GLM-5.4");
    expect(shortModelName("DeepSeek V4.1 Flash")).toBe("DeepSeek V4.1");
    expect(shortModelName("Inkling")).toBe("Inkling");
    expect(shortModelName("Inkling 2 Small")).toBe("Inkling 2 Small");
    expect(shortModelName("Inkling 2 Mini")).toBe("Inkling 2 Mini");
  });

  it("configures Season 4 with 36 model@effort guesser specs and Opus@low answerer", () => {
    expect(SEASON).toBe("season-4");
    expect(ANSWERER).toBe("anthropic/claude-opus-5.5@low");
    expect(BENCH_ROUTES).toEqual({ "*": "openrouter" });
    expect(GUESSERS).toHaveLength(36);

    for (const spec of GUESSERS) {
      const parsed = parseGuesserSpec(spec);
      expect(parsed.model).not.toContain("@");
      expect(parsed.effort).toBeDefined();
    }

    const answererParsed = parseGuesserSpec(ANSWERER);
    expect(answererParsed.model).toBe("anthropic/claude-opus-5.5");
    expect(answererParsed.effort).toBe("low");

    const tiers: Array<NonNullable<Target["tier"]>> = ["easy", "medium", "hard"];
    expect(tiers).toEqual(["easy", "medium", "hard"]);
  });
});
