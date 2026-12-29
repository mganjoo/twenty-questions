import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildReplaySummaries, createBenchChat, formatLeaderboardLine, formatRouteSummary, parseBenchArgs, runBench } from "../src/bench/cli";
import { ANSWERER, BENCH_ROUTES, GUESSERS } from "../src/bench/config";
import { type Job, pendingJobs, runJobs } from "../src/bench/runner";
import type { StoredTarget } from "../src/bench/store";
import { AnthropicClient } from "../src/engine/anthropic";
import { type ChatClient, type ChatRequest, type ChatResponse, KeyError } from "../src/engine/chat";
import { GoogleClient } from "../src/engine/google";
import { TypeSafeJev } from "../src/engine/jev";
import { MODELS, type Provider } from "../src/engine/models";
import { OpenAIClient } from "../src/engine/openai";
import { OpenRouterClient } from "../src/engine/openrouter";
import { leaderboard, parseGuesserSpec } from "../src/engine/scoring";
import { emptyUsage, type GameResult } from "../src/engine/types";
import { FakeUpstream } from "./fake-upstream";

const DIRECT = "openai=openai,anthropic=anthropic,google=google";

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
      google: make("google"),
    },
  };
}

describe("BENCH_ROUTES and CLI routing", () => {
  it("defaults every model to OpenRouter", () => {
    expect(BENCH_ROUTES).toEqual({ "*": "openrouter" });
  });

  it("sends every guesser and the answerer through one OpenRouter client by default", async () => {
    const { created, calls, factories } = makeFactories();
    const answererModel = parseGuesserSpec(ANSWERER).model;
    const { chat, summary } = createBenchChat({
      models: [...GUESSERS.map((g) => parseGuesserSpec(g).model), answererModel],
      env: { OPENROUTER_API_KEY: "or-key" },
      factories,
    });
    expect(summary).toBe(
      "anthropic=openrouter, openai=openrouter, google=openrouter, x-ai=openrouter, meta=openrouter, qwen=openrouter, z-ai=openrouter, deepseek=openrouter, thinkingmachines=openrouter",
    );
    expect(created).toEqual([{ provider: "openrouter", apiKey: "or-key" }]);
    await chat.chat({ model: "anthropic/claude-opus-5.5", messages: [{ role: "user", content: "hi" }] });
    await chat.chat({ model: answererModel, messages: [{ role: "user", content: "hi" }] });
    expect(calls).toEqual([
      { provider: "openrouter", model: "anthropic/claude-opus-5.5" },
      { provider: "openrouter", model: answererModel },
    ]);
  });

  it("parses --route alongside other run flags", () => {
    const parsed = parseBenchArgs(["run", "--budget", "5", "--route", "google=openrouter", "--guessers", "openai/gpt-5.6-sol"]);
    expect(parsed.cmd).toBe("run");
    expect(parsed.values.budget).toBe("5");
    expect(parsed.values.route).toBe("google=openrouter");
    expect(parsed.values.guessers).toBe("openai/gpt-5.6-sol");
  });

  it("wires direct routes across direct-supported models and answerer and dispatches each model to its provider", async () => {
    const { created, calls, factories } = makeFactories();
    const { chat, summary } = createBenchChat({
      models: [...MODELS.map((m) => m.id), parseGuesserSpec(ANSWERER).model],
      route: DIRECT,
      env: { OPENAI_API_KEY: "oa-key", ANTHROPIC_API_KEY: "an-key", GEMINI_API_KEY: "gg-key" },
      factories,
    });

    expect(summary).toBe("google=google, anthropic=anthropic, openai=openai");
    expect(created).toEqual([
      { provider: "google", apiKey: "gg-key" },
      { provider: "anthropic", apiKey: "an-key" },
      { provider: "openai", apiKey: "oa-key" },
    ]);

    for (const model of ["anthropic/claude-opus-5.5", "openai/gpt-5.6-sol", "google/gemini-3.8-flash"]) {
      await chat.chat({ model, messages: [{ role: "user", content: "hi" }] });
    }
    expect(calls).toEqual([
      { provider: "anthropic", model: "anthropic/claude-opus-5.5" },
      { provider: "openai", model: "openai/gpt-5.6-sol" },
      { provider: "google", model: "google/gemini-3.8-flash" },
    ]);
  });

  it("instantiates only clients required for the active models", () => {
    const { created, factories } = makeFactories();
    const { providers, summary } = createBenchChat({
      models: ["openai/gpt-5.6-sol", "google/gemini-4-hydrogen"],
      route: DIRECT,
      env: { OPENAI_API_KEY: "oa-key", GEMINI_API_KEY: "gg-key" },
      factories,
    });

    expect(providers).toEqual(["openai", "google"]);
    expect(summary).toBe("openai=openai, google=google");
    expect(created).toEqual([
      { provider: "openai", apiKey: "oa-key" },
      { provider: "google", apiKey: "gg-key" },
    ]);
  });

  it("supports --route overrides (global openrouter, vendor override, exact model override)", async () => {
    const allOr = makeFactories();
    const r1 = createBenchChat({
      models: ["openai/gpt-5.6-sol", "anthropic/claude-opus-5.5", "google/gemini-4-hydrogen"],
      route: "openrouter",
      env: { OPENROUTER_API_KEY: "or-key" },
      factories: allOr.factories,
    });
    expect(allOr.created).toEqual([{ provider: "openrouter", apiKey: "or-key" }]);
    expect(r1.summary).toBe("openai=openrouter, anthropic=openrouter, google=openrouter");
    await r1.chat.chat({ model: "openai/gpt-5.6-sol", messages: [{ role: "user", content: "hi" }] });
    await r1.chat.chat({ model: "anthropic/claude-opus-5.5", messages: [{ role: "user", content: "hi" }] });
    await r1.chat.chat({ model: "google/gemini-4-hydrogen", messages: [{ role: "user", content: "hi" }] });
    expect(allOr.calls).toEqual([
      { provider: "openrouter", model: "openai/gpt-5.6-sol" },
      { provider: "openrouter", model: "anthropic/claude-opus-5.5" },
      { provider: "openrouter", model: "google/gemini-4-hydrogen" },
    ]);

    const vendorOverride = makeFactories();
    const r2 = createBenchChat({
      models: ["openai/gpt-5.6-sol", "anthropic/claude-opus-5.5", "google/gemini-4-hydrogen"],
      route: "anthropic=anthropic",
      env: { OPENROUTER_API_KEY: "or-key", ANTHROPIC_API_KEY: "an-key" },
      factories: vendorOverride.factories,
    });
    expect(vendorOverride.created).toEqual([
      { provider: "openrouter", apiKey: "or-key" },
      { provider: "anthropic", apiKey: "an-key" },
    ]);
    expect(r2.summary).toBe("openai=openrouter, anthropic=anthropic, google=openrouter");

    const modelOverride = formatRouteSummary(
      ["openai/gpt-5.6-sol", "openai/gpt-5.6-luna", "google/gemini-4-hydrogen"],
      { ...BENCH_ROUTES, "openai/gpt-5.6-sol": "openai" },
    );
    expect(modelOverride).toBe("openai/gpt-5.6-sol=openai, openai/gpt-5.6-luna=openrouter, google=openrouter");
  });

  it("fails fast with env var and model name when a required key is missing (never falls back to OpenRouter)", () => {
    expect(() =>
      createBenchChat({
        models: ["openai/gpt-5.6-sol", "google/gemini-4-hydrogen"],
        route: DIRECT,
        env: { OPENROUTER_API_KEY: "or-key", GEMINI_API_KEY: "gg-key" },
      }),
    ).toThrow(/OPENAI_API_KEY.*"openai".*openai\/gpt-5\.6-sol/);

    expect(() =>
      createBenchChat({
        models: ["anthropic/claude-opus-5.5", "google/gemini-4-hydrogen"],
        route: DIRECT,
        env: { OPENROUTER_API_KEY: "or-key", GEMINI_API_KEY: "gg-key" },
      }),
    ).toThrow(/ANTHROPIC_API_KEY.*"anthropic".*anthropic\/claude-opus-5\.5/);

    expect(() =>
      createBenchChat({
        models: ["google/gemini-4-hydrogen"],
        route: DIRECT,
        env: { OPENROUTER_API_KEY: "or-key" },
      }),
    ).toThrow(/GEMINI_API_KEY.*"google".*google\/gemini-4-hydrogen/);

    expect(() =>
      createBenchChat({
        models: ["openai/gpt-5.6-sol", "google/gemini-4-hydrogen"],
        route: "openrouter",
        env: { OPENAI_API_KEY: "oa-key", GEMINI_API_KEY: "gg-key" },
      }),
    ).toThrow(/OPENROUTER_API_KEY.*"openrouter"/);

    expect(() =>
      createBenchChat({
        models: ["openai/gpt-5.6-sol", "google/gemini-4-hydrogen"],
        env: { OPENAI_API_KEY: "oa-key", GEMINI_API_KEY: "gg-key" },
      }),
    ).toThrow(/OPENROUTER_API_KEY.*"openrouter"/);

    expect(() =>
      createBenchChat({
        models: ["google/gemini-4-hydrogen"],
        route: "google=openai",
        env: { OPENAI_API_KEY: "oa-key" },
      }),
    ).toThrow(/targets "google"/);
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
        env: { OPENROUTER_API_KEY: "or-key", JEV_API_KEY: "jev-key" },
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
    expect(logs[1]).toBe("routes: openai=openrouter, anthropic=openrouter");

    let calledOnMissingKey = false;
    await expect(
      runBench(
        { run: "pilot", guessers: "openai/gpt-5.6-sol", targets: "paris", trials: 1, budget: 5, concurrency: 2, route: DIRECT },
        {
          loadTargets: () => [target],
          env: { OPENROUTER_API_KEY: "or-key", GEMINI_API_KEY: "gg-key", JEV_API_KEY: "jev-key" },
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
      models: ["openai/gpt-5.6-sol", "anthropic/claude-opus-5.5", "google/gemini-4-hydrogen"],
      route: DIRECT,
      env: { OPENAI_API_KEY: "oa-k", ANTHROPIC_API_KEY: "an-k", GEMINI_API_KEY: "gg-k" },
      factories: {
        openrouter: (apiKey) => new OpenRouterClient({ apiKey, baseUrl: "http://fake/openrouter", fetch: fake.fetch, retries: 0 }),
        openai: (apiKey) => new OpenAIClient({ apiKey, baseUrl: "http://fake/openai", fetch: fake.fetch, retries: 0 }),
        anthropic: (apiKey) => new AnthropicClient({ apiKey, baseUrl: "http://fake/anthropic", fetch: fake.fetch, retries: 0 }),
        google: (apiKey) => new GoogleClient({ apiKey, baseUrl: "http://fake/google", fetch: fake.fetch, retries: 0 }),
      },
    });

    const oa = await chat.chat({ model: "openai/gpt-5.6-sol", messages: [{ role: "user", content: "hi" }] });
    const an = await chat.chat({ model: "anthropic/claude-opus-5.5", messages: [{ role: "user", content: "hi" }] });
    const gg = await chat.chat({ model: "google/gemini-4-hydrogen", messages: [{ role: "user", content: "hi" }] });

    expect(fake.openaiKeys).toEqual(["oa-k"]);
    expect(fake.anthropicKeys).toEqual(["an-k"]);
    expect(fake.googleKeys).toEqual(["gg-k"]);
    expect(fake.chatKeys).toEqual([]);
    expect(oa.usage.cost).toBeGreaterThan(0);
    expect(an.usage.cost).toBeGreaterThan(0);
    expect(gg.usage.cost).toBeGreaterThan(0);
  });

  it("parses model@effort in runBench, strips effort for routing, and rejects invalid efforts before running", async () => {
    const target: StoredTarget = {
      id: "paris",
      title: "Paris",
      category: "place",
      revid: 1,
      redirects: [],
      private: false,
    };

    const capturedJobs: Job[] = [];
    const logs: string[] = [];
    const { created, factories } = makeFactories();

    await runBench(
      {
        run: "effort-pilot",
        guessers: "openai/gpt-5.6-sol@low,openai/gpt-5.6-sol@high,anthropic/claude-haiku-5.5",
        targets: "paris",
        trials: 1,
        budget: 5,
        concurrency: 2,
        route: DIRECT,
      },
      {
        loadTargets: () => [target],
        env: { OPENAI_API_KEY: "oa-key", ANTHROPIC_API_KEY: "an-key", GEMINI_API_KEY: "gg-key", JEV_API_KEY: "jev-key" },
        factories,
        jev: new TypeSafeJev("jev-key"),
        log: (m) => logs.push(m),
        runJobs: async (o) => {
          capturedJobs.push(...o.jobs);
          return { spent: 0, results: [], stoppedForBudget: false };
        },
      },
    );

    expect(created.map((c) => c.provider)).toEqual(["openai", "anthropic"]);
    expect(logs[1]).toBe("routes: openai=openai, anthropic=anthropic");
    expect(capturedJobs.map((j) => ({ guesser: j.guesser, effort: j.effort, hasEffortKey: "effort" in j }))).toEqual([
      { guesser: "openai/gpt-5.6-sol", effort: "low", hasEffortKey: true },
      { guesser: "openai/gpt-5.6-sol", effort: "high", hasEffortKey: true },
      { guesser: "anthropic/claude-haiku-5.5", effort: undefined, hasEffortKey: false },
    ]);

    let ranOnInvalid = false;
    await expect(
      runBench(
        {
          run: "bad",
          guessers: "openai/gpt-5.6-sol@turbo",
          targets: "paris",
          trials: 1,
          budget: 5,
          concurrency: 1,
        },
        {
          loadTargets: () => [target],
          env: { OPENROUTER_API_KEY: "or-key", JEV_API_KEY: "jev-key" },
          jev: new TypeSafeJev("jev-key"),
          runJobs: async () => {
            ranOnInvalid = true;
            return { spent: 0, results: [], stoppedForBudget: false };
          },
        },
      ),
    ).rejects.toThrow(/invalid reasoning effort "turbo"/);
    expect(ranOnInvalid).toBe(false);
  });

  it("parses --answerer and --stratify, routes the overridden answerer, and runs a stratified subset", async () => {
    const parsed = parseBenchArgs(["run", "--budget", "3", "--answerer", "google/gemini-4-hydrogen", "--stratify", "6", "--trials", "1", "--run", "alt"]);
    expect(parsed.values.answerer).toBe("google/gemini-4-hydrogen");
    expect(parsed.values.stratify).toBe("6");
    const cmp = parseBenchArgs(["compare", "--base", "main", "--alt", "alt"]);
    expect(cmp).toMatchObject({ cmd: "compare", values: { base: "main", alt: "alt" } });

    const categories = ["animal", "creative work", "fictional character", "food", "person", "place"] as const;
    const pool: StoredTarget[] = categories.flatMap((category) =>
      (["easy", "hard"] as const).map((tier) => ({ id: `${category}-${tier}`, title: category, category, tier, redirects: [], private: false })),
    );
    const logs: string[] = [];
    let captured: { jobs: Job[]; answerer?: string } | undefined;
    const { created, factories } = makeFactories();
    await runBench(
      { run: "alt", guessers: "openai/gpt-5.6-sol", trials: 1, budget: 3, concurrency: 1, route: "google=google", answerer: "google/gemini-4-hydrogen", stratify: 6 },
      {
        loadTargets: () => pool,
        env: { OPENROUTER_API_KEY: "or-key", GEMINI_API_KEY: "gg-key", JEV_API_KEY: "jev-key" },
        factories,
        jev: new TypeSafeJev("jev-key"),
        log: (m) => logs.push(m),
        runJobs: async (o) => {
          captured = { jobs: o.jobs, answerer: o.answerer };
          return { spent: 0, results: [], stoppedForBudget: false };
        },
      },
    );
    // The overridden answerer, not the default Haiku, decides which clients get built: no anthropic route appears.
    expect(created.map((c) => c.provider)).toEqual(["openrouter", "google"]);
    expect(captured!.answerer).toBe("google/gemini-4-hydrogen");
    expect(captured!.jobs.map((j) => j.target.category)).toEqual([...categories]);
    expect(new Set(captured!.jobs.map((j) => j.target.tier))).toEqual(new Set(["easy", "hard"]));
    expect(logs[0]).toMatch(/^stratified sample: 6 targets/);
    expect(logs).toContain("routes: openai=openrouter, google=google");
    expect(logs).toContain("answerer: google/gemini-4-hydrogen");

    await expect(
      runBench(
        { run: "main", trials: 1, budget: 3, concurrency: 1, answerer: "google/gemini-4-hydrogen" },
        { loadTargets: () => pool, env: { OPENROUTER_API_KEY: "or-key", JEV_API_KEY: "jev-key" }, jev: new TypeSafeJev("jev-key"), log: () => {} },
      ),
    ).rejects.toThrow(/own --run name/);
  });

  it("leaves runJobs' answerer unset when --answerer is not given", async () => {
    const target: StoredTarget = { id: "paris", title: "Paris", category: "place", redirects: [], private: false };
    let opts: Record<string, unknown> | undefined;
    await runBench(
      { run: "main", guessers: "openai/gpt-5.6-sol", trials: 1, budget: 1, concurrency: 1 },
      {
        loadTargets: () => [target],
        env: { OPENROUTER_API_KEY: "or-key", JEV_API_KEY: "jev-key" },
        factories: makeFactories().factories,
        jev: new TypeSafeJev("jev-key"),
        log: () => {},
        runJobs: async (o) => {
          opts = o as unknown as Record<string, unknown>;
          return { spent: 0, results: [], stoppedForBudget: false };
        },
      },
    );
    expect("answerer" in opts!).toBe(false);
  });

  it("includes guesserEffort on replay summaries when present and formats aggregate CLI lines with winRate ±CI", () => {
    const mk = (id: string, targetId: string, turnsUsed: number, guesserEffort?: "low" | "high"): GameResult => ({
      id,
      target: { id: targetId, title: targetId, category: "place" },
      guesser: "openai/gpt-5.6-sol",
      ...(guesserEffort ? { guesserEffort } : {}),
      answerer: ANSWERER,
      revealCategory: true,
      outcome: "won",
      turnsUsed,
      events: [],
      usage: { guesser: { ...emptyUsage(), cost: 0.042 }, answerer: { ...emptyUsage(), cost: 0.015 }, judge: emptyUsage() },
      durationMs: 1000,
      startedAt: "",
    });

    const games = [mk("g1", "t1", 10, "high"), mk("g2", "t2", 14, "high"), mk("g3", "t1", 16)];
    const replays = buildReplaySummaries(games);
    expect(replays[0]).toMatchObject({ id: "g1", guesser: "openai/gpt-5.6-sol", guesserEffort: "high", turnsUsed: 10 });
    expect("guesserEffort" in replays[2]!).toBe(false);

    const rows = leaderboard(games);
    const highLine = formatLeaderboardLine(rows[0]!);
    const bareLine = formatLeaderboardLine(rows[1]!);
    expect(highLine).toContain("openai/gpt-5.6-sol@high");
    expect(highLine).toContain("win 100% ±0%");
    expect(highLine).toContain("turns 12.0");
    expect(highLine).toContain("$0.042/game");
    expect(bareLine).toContain("openai/gpt-5.6-sol");
    expect(bareLine).not.toContain("@");
    expect(bareLine).toContain("win 100%");
    expect(bareLine).toContain("turns 16.0");
    expect(bareLine).not.toContain("±");
  });

  it("supports --answerer model@effort in runBench and forwards effort to LlmAnswerer in runJobs", async () => {
    const target: StoredTarget = { id: "paris", title: "Paris", category: "place", redirects: [], private: false };
    const logs: string[] = [];
    let capturedAnswerer: string | undefined;
    const { created, factories } = makeFactories();

    await runBench(
      {
        run: "ans-effort",
        guessers: "openai/gpt-5.6-sol",
        targets: "paris",
        trials: 1,
        budget: 3,
        concurrency: 1,
        route: "google=google",
        answerer: "google/gemini-3.8-flash@low",
      },
      {
        loadTargets: () => [target],
        env: { OPENROUTER_API_KEY: "or-key", GEMINI_API_KEY: "gg-key", JEV_API_KEY: "jev-key" },
        factories,
        jev: new TypeSafeJev("jev-key"),
        log: (m) => logs.push(m),
        runJobs: async (o) => {
          capturedAnswerer = o.answerer;
          return { spent: 0, results: [], stoppedForBudget: false };
        },
      },
    );
    expect(created.map((c) => c.provider)).toEqual(["openrouter", "google"]);
    expect(logs).toContain("routes: openai=openrouter, google=google");
    expect(logs).toContain("answerer: google/gemini-3.8-flash@low");
    expect(capturedAnswerer).toBe("google/gemini-3.8-flash@low");

    await expect(
      runBench(
        { run: "ans-bad", guessers: "openai/gpt-5.6-sol", targets: "paris", trials: 1, budget: 3, concurrency: 1, answerer: "google/gemini-3.8-flash@turbo" },
        { loadTargets: () => [target], env: { OPENROUTER_API_KEY: "or-key", JEV_API_KEY: "jev-key" }, jev: new TypeSafeJev("jev-key"), log: () => {} },
      ),
    ).rejects.toThrow(/invalid reasoning effort "turbo"/);

    // End-to-end check that runJobs strips @effort for LlmAnswerer model and forwards reasoningEffort.
    const seenReqs: ChatRequest[] = [];
    let guesserTurn = 0;
    const chat: ChatClient = {
      async chat(req: ChatRequest): Promise<ChatResponse> {
        seenReqs.push(req);
        if (req.model === "openai/gpt-5.6-sol") {
          guesserTurn++;
          const call =
            guesserTurn === 1
              ? { id: "c1", type: "function" as const, function: { name: "ask_question", arguments: JSON.stringify({ question: "Is it in Europe?" }) } }
              : { id: "c2", type: "function" as const, function: { name: "make_guess", arguments: JSON.stringify({ guess: "Paris" }) } };
          return {
            message: { role: "assistant", content: null, tool_calls: [call] },
            finishReason: "tool_calls",
            usage: { ...emptyUsage(), calls: 1, cost: 0.001 },
          };
        }
        return {
          message: { role: "assistant", content: "Yes\nParis is in Europe [L1]." },
          finishReason: "stop",
          usage: { ...emptyUsage(), calls: 1, cost: 0.001 },
        };
      },
    };
    const saved: GameResult[] = [];
    const out = await runJobs({
      run: "ans-effort",
      jobs: [{ target, guesser: "openai/gpt-5.6-sol", trial: 1 }],
      budget: 1,
      concurrency: 1,
      chat,
      jev: new TypeSafeJev("jev-key"),
      answerer: "google/gemini-3.8-flash@low",
      log: () => {},
      loadArticle: () => "Paris is the capital of France in Europe.\n",
      resultPath: () => "/nonexistent/path/game.json",
      writeJson: (_path, data) => saved.push(data as GameResult),
    });
    expect(out.results).toHaveLength(1);
    expect(saved[0]!.outcome).toBe("won");
    expect(saved[0]!.answerer).toBe("google/gemini-3.8-flash@low");
    const ansReqs = seenReqs.filter((r) => r.model === "google/gemini-3.8-flash");
    expect(ansReqs).toHaveLength(1);
    expect(ansReqs[0]!.reasoningEffort).toBe("low");
  });

  it("aborts remaining queued jobs without writing forfeit JSONs when OpenRouter returns an Anthropic billing 400 mid-run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tq-bench-keyerr-"));
    try {
      const targets: StoredTarget[] = ["paris", "tokyo", "cairo", "lima", "oslo"].map((id) => ({
        id,
        title: id[0]!.toUpperCase() + id.slice(1),
        category: "place",
        revid: 1,
        redirects: [],
        private: false,
      }));
      const pathOf = (_t: StoredTarget, run: string, id: string) => join(dir, run, `${id}.json`);
      const jobs: Job[] = targets.map((target) => ({ target, guesser: "openai/gpt-5.6-sol", trial: 1 }));

      let answererCalls = 0;
      let guesserCalls = 0;
      const seenModels: string[] = [];
      const fetchFn = (async (_url: string, init: RequestInit) => {
        const body = JSON.parse(init.body as string);
        seenModels.push(body.model);
        if (body.model === "openai/gpt-5.6-sol") {
          guesserCalls++;
          // First game: ask a question, then guess "Paris". Subsequent games: ask a question.
          const toolCall =
            guesserCalls === 2
              ? { id: `c_${guesserCalls}`, type: "function", function: { name: "make_guess", arguments: JSON.stringify({ guess: "Paris" }) } }
              : { id: `c_${guesserCalls}`, type: "function", function: { name: "ask_question", arguments: JSON.stringify({ question: "Is it in Europe?" }) } };
          return Response.json({
            choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [toolCall] } }],
            usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.005 },
          });
        }
        // Answerer: succeed on first game, then hit Anthropic BYOK workspace spend limit on second game.
        answererCalls++;
        if (answererCalls === 1) {
          return Response.json({
            choices: [{ finish_reason: "stop", message: { content: "Yes\nParis is in Europe [L1]." } }],
            usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.002 },
          });
        }
        return Response.json(
          {
            error: {
              message: "Provider returned error",
              code: 400,
              metadata: {
                raw: JSON.stringify({
                  type: "error",
                  error: {
                    type: "invalid_request_error",
                    message: "You have reached your specified workspace API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.",
                  },
                }),
                provider_name: "Anthropic",
                is_byok: true,
              },
            },
          },
          { status: 400 },
        );
      }) as unknown as typeof fetch;

      const chat = new OpenRouterClient({ apiKey: "or-test-key", fetch: fetchFn, retries: 0 });
      const logs: string[] = [];
      const out = await runJobs({
        run: "s4-test",
        jobs,
        budget: 10,
        concurrency: 1,
        chat,
        jev: new TypeSafeJev("jev-key"),
        answerer: "anthropic/claude-opus-5.5@low",
        log: (m) => logs.push(m),
        loadArticle: (t) => `${t.title} is a city.\n`,
        resultPath: pathOf,
      });

      // First game succeeded and was saved; second game aborted on KeyError with no result file; jobs 3-5 never ran.
      expect(out.results).toHaveLength(1);
      expect(out.results[0]!.outcome).toBe("won");
      expect(out.stoppedForBudget).toBe(false);
      expect(out.keyError).toBeInstanceOf(KeyError);
      expect(out.keyError?.problem).toBe("key_out_of_credit");
      expect(out.spent).toBeCloseTo(0.005 * 3 + 0.002, 10);
      expect(guesserCalls).toBe(3); // 2 turns on Paris + 1 turn on Tokyo; Cairo/Lima/Oslo never touched.
      expect(answererCalls).toBe(2);

      // Only Paris has a result file; Tokyo..Oslo are still pending for retry.
      const remaining = pendingJobs("s4-test", jobs, pathOf);
      expect(remaining.map((j) => j.target.id)).toEqual(["tokyo", "cairo", "lima", "oslo"]);
      expect(existsSync(pathOf(targets[1]!, "s4-test", "openai-gpt-5.6-sol__tokyo__t1"))).toBe(false);

      // Clear stop log names the failing model, provider, problem, and upstream reason.
      const stopLog = logs.find((l) => l.includes("stopping run:"));
      expect(stopLog).toBeDefined();
      expect(stopLog).toContain("key_out_of_credit");
      expect(stopLog).toContain("anthropic/claude-opus-5.5");
      expect(stopLog).toContain("openrouter (Anthropic)");
      expect(stopLog).toContain("workspace API usage limits");
      expect(logs.some((l) => l.startsWith("crashed"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("aborts concurrent in-flight games cleanly on guesser KeyError without writing bogus forfeits or errors", async () => {
    const targets: StoredTarget[] = ["t1", "t2", "t3", "t4", "t5", "t6"].map((id) => ({
      id,
      title: id,
      category: "place",
      revid: 1,
      redirects: [],
      private: false,
    }));
    const jobs: Job[] = targets.map((target) => ({ target, guesser: "openai/gpt-5.6-sol", trial: 1 }));

    let started = 0;
    let abortedSignals = 0;
    const chat: ChatClient = {
      async chat(req: ChatRequest, signal?: AbortSignal): Promise<ChatResponse> {
        started++;
        const n = started;
        if (n === 1) {
          // Let sibling workers enter in-flight state, then fail with key_invalid.
          await new Promise((r) => setTimeout(r, 15));
          throw new KeyError("key_invalid", { model: req.model, provider: "openai", detail: "Incorrect API key provided" });
        }
        // In-flight sibling workers wait for abort signal.
        return await new Promise<ChatResponse>((_resolve, reject) => {
          const onAbort = () => {
            abortedSignals++;
            reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    };

    const saved: GameResult[] = [];
    const logs: string[] = [];
    const out = await runJobs({
      run: "conc-test",
      jobs,
      budget: 10,
      concurrency: 3,
      chat,
      jev: new TypeSafeJev("jev-key"),
      log: (m) => logs.push(m),
      loadArticle: () => "Some article.\n",
      resultPath: () => "/nonexistent/conc.json",
      writeJson: (_path, data) => saved.push(data as GameResult),
    });

    expect(out.results).toHaveLength(0);
    expect(saved).toHaveLength(0);
    expect(out.keyError).toBeInstanceOf(KeyError);
    expect(out.keyError?.problem).toBe("key_invalid");
    // Only the 3 initial concurrent slots ever called chat; jobs 4-6 were never started.
    expect(started).toBe(3);
    expect(abortedSignals).toBe(2);
    expect(logs.filter((l) => l.includes("stopping run:"))).toHaveLength(1);
    expect(logs[0]).toContain("openai/gpt-5.6-sol");
    expect(logs[0]).toContain("openai");
    expect(logs[0]).toContain("Incorrect API key provided");
    expect(logs.some((l) => l.startsWith("crashed"))).toBe(false);
  });

  it("logs the keyError stop reason in runBench summary", async () => {
    const target: StoredTarget = { id: "paris", title: "Paris", category: "place", revid: 1, redirects: [], private: false };
    const logs: string[] = [];
    const res = await runBench(
      { run: "pilot", guessers: "openai/gpt-5.6-sol", targets: "paris", trials: 1, budget: 5, concurrency: 1 },
      {
        loadTargets: () => [target],
        env: { OPENROUTER_API_KEY: "or-key", JEV_API_KEY: "jev-key" },
        factories: makeFactories().factories,
        jev: new TypeSafeJev("jev-key"),
        log: (m) => logs.push(m),
        runJobs: async () => ({
          spent: 0.01,
          results: [],
          stoppedForBudget: false,
          keyError: new KeyError("key_out_of_credit", { model: "anthropic/claude-opus-5.5", provider: "openrouter (Anthropic)" }),
        }),
      },
    );
    expect(res.keyError?.problem).toBe("key_out_of_credit");
    expect(logs.at(-1)).toContain("(stopped: key_out_of_credit)");
  });
});
