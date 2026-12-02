import { describe, expect, it } from "vitest";
import { createBenchChat, formatRouteSummary, parseBenchArgs, runBench } from "../src/bench/cli";
import { ANSWERER, BENCH_ROUTES, GUESSERS } from "../src/bench/config";
import type { StoredTarget } from "../src/bench/store";
import { AnthropicClient } from "../src/engine/anthropic";
import type { ChatClient, ChatRequest, ChatResponse } from "../src/engine/chat";
import { TypeSafeJev } from "../src/engine/jev";
import type { Provider } from "../src/engine/models";
import { OpenAIClient } from "../src/engine/openai";
import { OpenRouterClient } from "../src/engine/openrouter";
import { emptyUsage } from "../src/engine/types";
import { FakeUpstream } from "./fake-upstream";

const stubResponse = (content: string): ChatResponse => ({
  message: { role: "assistant", content },
  finishReason: "stop",
  usage: { ...emptyUsage(), calls: 1, cost: 0.01 },
});

function makeFactories() {
  const created: Array<{ provider: Provider; apiKey: string }> = [];
  const calls: Array<{ provider: Provider; model: string }> = [];
  const make =
    (provider: Provider) =>
    (apiKey: string): ChatClient => {
      created.push({ provider, apiKey });
      return {
        async chat(req: ChatRequest) {
          calls.push({ provider, model: req.model });
          return stubResponse(`${provider}:${req.model}`);
        },
      };
    };
  return {
    created,
    calls,
    factories: {
      openrouter: make("openrouter"),
      openai: make("openai"),
      anthropic: make("anthropic"),
    },
  };
}

describe("BENCH_ROUTES and CLI routing", () => {
  it("defaults to direct OpenAI, direct Anthropic, and OpenRouter for Google", () => {
    expect(BENCH_ROUTES).toEqual({
      openai: "openai",
      anthropic: "anthropic",
      google: "openrouter",
    });
  });

  it("parses --route alongside other run flags", () => {
    const parsed = parseBenchArgs(["run", "--budget", "5", "--route", "openai=openrouter", "--guessers", "openai/gpt-5.6-sol"]);
    expect(parsed.cmd).toBe("run");
    expect(parsed.values.budget).toBe("5");
    expect(parsed.values.route).toBe("openai=openrouter");
    expect(parsed.values.guessers).toBe("openai/gpt-5.6-sol");
  });

  it("wires default routes across all guessers and answerer and dispatches each model to its provider", async () => {
    const { created, calls, factories } = makeFactories();
    const { chat, summary } = createBenchChat({
      models: [...GUESSERS, ANSWERER],
      env: { OPENROUTER_API_KEY: "or-key", OPENAI_API_KEY: "oa-key", ANTHROPIC_API_KEY: "an-key" },
      factories,
    });

    expect(summary).toBe("anthropic=anthropic, openai=openai, google=openrouter");
    expect(created).toEqual([
      { provider: "anthropic", apiKey: "an-key" },
      { provider: "openai", apiKey: "oa-key" },
      { provider: "openrouter", apiKey: "or-key" },
    ]);

    for (const model of ["anthropic/claude-opus-5.5", "openai/gpt-5.6-sol", "google/gemini-3.8-flash"]) {
      await chat.chat({ model, messages: [{ role: "user", content: "hi" }] });
    }
    expect(calls).toEqual([
      { provider: "anthropic", model: "anthropic/claude-opus-5.5" },
      { provider: "openai", model: "openai/gpt-5.6-sol" },
      { provider: "openrouter", model: "google/gemini-3.8-flash" },
    ]);
  });

  it("instantiates only clients required for the active models", () => {
    const { created, factories } = makeFactories();
    const { providers, summary } = createBenchChat({
      models: ["openai/gpt-5.6-sol", ANSWERER],
      env: { OPENROUTER_API_KEY: "or-key", OPENAI_API_KEY: "oa-key" },
      factories,
    });

    expect(providers).toEqual(["openai", "openrouter"]);
    expect(summary).toBe("openai=openai, google=openrouter");
    expect(created).toEqual([
      { provider: "openai", apiKey: "oa-key" },
      { provider: "openrouter", apiKey: "or-key" },
    ]);
  });

  it("supports --route overrides (global openrouter, vendor override, exact model override)", async () => {
    const allOr = makeFactories();
    const r1 = createBenchChat({
      models: ["openai/gpt-5.6-sol", "anthropic/claude-opus-5.5", ANSWERER],
      route: "openrouter",
      env: { OPENROUTER_API_KEY: "or-key" },
      factories: allOr.factories,
    });
    expect(allOr.created).toEqual([{ provider: "openrouter", apiKey: "or-key" }]);
    expect(r1.summary).toBe("openai=openrouter, anthropic=openrouter, google=openrouter");
    await r1.chat.chat({ model: "openai/gpt-5.6-sol", messages: [{ role: "user", content: "hi" }] });
    await r1.chat.chat({ model: "anthropic/claude-opus-5.5", messages: [{ role: "user", content: "hi" }] });
    expect(allOr.calls).toEqual([
      { provider: "openrouter", model: "openai/gpt-5.6-sol" },
      { provider: "openrouter", model: "anthropic/claude-opus-5.5" },
    ]);

    const vendorOverride = makeFactories();
    const r2 = createBenchChat({
      models: ["openai/gpt-5.6-sol", "anthropic/claude-opus-5.5", ANSWERER],
      route: "openai=openrouter",
      env: { OPENROUTER_API_KEY: "or-key", ANTHROPIC_API_KEY: "an-key" },
      factories: vendorOverride.factories,
    });
    expect(vendorOverride.created).toEqual([
      { provider: "openrouter", apiKey: "or-key" },
      { provider: "anthropic", apiKey: "an-key" },
    ]);
    expect(r2.summary).toBe("openai=openrouter, anthropic=anthropic, google=openrouter");

    const modelOverride = formatRouteSummary(
      ["openai/gpt-5.6-sol", "openai/gpt-5.6-luna", ANSWERER],
      { ...BENCH_ROUTES, "openai/gpt-5.6-sol": "openrouter" },
    );
    expect(modelOverride).toBe("openai/gpt-5.6-sol=openrouter, openai/gpt-5.6-luna=openai, google=openrouter");
  });

  it("fails fast with env var and model name when a required key is missing (never falls back to OpenRouter)", () => {
    expect(() =>
      createBenchChat({
        models: ["openai/gpt-5.6-sol", ANSWERER],
        env: { OPENROUTER_API_KEY: "or-key" },
      }),
    ).toThrow(/OPENAI_API_KEY.*"openai".*openai\/gpt-5\.6-sol/);

    expect(() =>
      createBenchChat({
        models: ["anthropic/claude-opus-5.5", ANSWERER],
        env: { OPENROUTER_API_KEY: "or-key" },
      }),
    ).toThrow(/ANTHROPIC_API_KEY.*"anthropic".*anthropic\/claude-opus-5\.5/);

    expect(() =>
      createBenchChat({
        models: ["openai/gpt-5.6-sol", ANSWERER],
        route: "openrouter",
        env: { OPENAI_API_KEY: "oa-key" },
      }),
    ).toThrow(/OPENROUTER_API_KEY.*"openrouter"/);

    expect(() =>
      createBenchChat({
        models: [ANSWERER],
        route: "google=openai",
        env: { OPENAI_API_KEY: "oa-key" },
      }),
    ).toThrow(/no direct model spec/);
  });

  it("logs active routing on startup and fails before running any jobs if a key is missing", async () => {
    const target: StoredTarget = {
      id: "paris",
      title: "Paris",
      category: "place",
      revid: 1,
      redirects: [],
      private: false,
    };

    const logs: string[] = [];
    let ranJobs = 0;
    const { factories } = makeFactories();
    await runBench(
      { run: "pilot", guessers: "openai/gpt-5.6-sol,anthropic/claude-haiku-5.5", targets: "paris", trials: 1, budget: 5, concurrency: 2 },
      {
        loadTargets: () => [target],
        env: { OPENROUTER_API_KEY: "or-key", OPENAI_API_KEY: "oa-key", ANTHROPIC_API_KEY: "an-key", JEV_API_KEY: "jev-key" },
        factories,
        jev: new TypeSafeJev("jev-key"),
        log: (m) => logs.push(m),
        runJobs: async (o) => {
          ranJobs = o.jobs.length;
          return { spent: 0.12, results: [], stoppedForBudget: false };
        },
      },
    );
    expect(ranJobs).toBe(2);
    expect(logs[0]).toBe("2 games, budget $5, concurrency 2");
    expect(logs[1]).toBe("routes: openai=openai, anthropic=anthropic, google=openrouter");

    let calledOnMissingKey = false;
    await expect(
      runBench(
        { run: "pilot", guessers: "openai/gpt-5.6-sol", targets: "paris", trials: 1, budget: 5, concurrency: 2 },
        {
          loadTargets: () => [target],
          env: { OPENROUTER_API_KEY: "or-key", JEV_API_KEY: "jev-key" },
          jev: new TypeSafeJev("jev-key"),
          log: () => {},
          runJobs: async () => {
            calledOnMissingKey = true;
            return { spent: 0, results: [], stoppedForBudget: false };
          },
        },
      ),
    ).rejects.toThrow(/OPENAI_API_KEY/);
    expect(calledOnMissingKey).toBe(false);
  });

  it("direct-provider calls compute nominal USD usage.cost against FakeUpstream", async () => {
    const fake = new FakeUpstream();
    const { chat } = createBenchChat({
      models: ["openai/gpt-5.6-sol", "anthropic/claude-opus-5.5", ANSWERER],
      env: { OPENROUTER_API_KEY: "or-k", OPENAI_API_KEY: "oa-k", ANTHROPIC_API_KEY: "an-k" },
      factories: {
        openrouter: (apiKey) => new OpenRouterClient({ apiKey, baseUrl: "http://fake/openrouter", fetch: fake.fetch, retries: 0 }),
        openai: (apiKey) => new OpenAIClient({ apiKey, baseUrl: "http://fake/openai", fetch: fake.fetch, retries: 0 }),
        anthropic: (apiKey) => new AnthropicClient({ apiKey, baseUrl: "http://fake/anthropic", fetch: fake.fetch, retries: 0 }),
      },
    });

    const oa = await chat.chat({ model: "openai/gpt-5.6-sol", messages: [{ role: "user", content: "hi" }] });
    const an = await chat.chat({ model: "anthropic/claude-opus-5.5", messages: [{ role: "user", content: "hi" }] });
    const gg = await chat.chat({ model: ANSWERER, messages: [{ role: "user", content: "hi" }] });

    expect(fake.openaiKeys).toEqual(["oa-k"]);
    expect(fake.anthropicKeys).toEqual(["an-k"]);
    expect(fake.chatKeys).toEqual(["or-k"]);
    expect(oa.usage.cost).toBeGreaterThan(0);
    expect(an.usage.cost).toBeGreaterThan(0);
    expect(gg.usage.cost).toBeGreaterThan(0);
  });
});
