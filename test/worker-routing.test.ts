import { describe, expect, it, vi } from "vitest";
import { RoutingChatClient } from "../src/engine/router";
import { gameCost } from "../src/engine/scoring";
import { Caps } from "../src/relay/caps";
import { type WorkerDepsEnv, depsFor } from "../src/server/deps";
import { type GameConfig, GameRun, hashPlayToken } from "../src/server/runner";
import { FakeUpstream } from "./fake-upstream";
import { MemoryStore, driveRun } from "./helpers";

const baseConfig: GameConfig = {
  id: "g-route",
  title: "Paris",
  revid: 1,
  category: "place",
  redirects: [],
  article: "# Paris\n\nParis is the capital of France.\n",
  revealCategory: true,
  guesser: "google/gemini-4-hydrogen",
  answerer: "google/gemini-3.8-flash",
};

function makeEnv(caps: Caps, overrides: Partial<WorkerDepsEnv> = {}): WorkerDepsEnv {
  return {
    OPENROUTER_API_KEY: "site-or-key",
    OPENAI_API_KEY: "site-oa-key",
    ANTHROPIC_API_KEY: "site-an-key",
    GEMINI_API_KEY: "site-gg-key",
    JEV_API_KEY: "site-jev-key",
    DEV_UPSTREAM: "http://localhost:5399",
    CAPS: { getByName: () => caps },
    ...overrides,
  };
}

describe("Worker depsFor routing", () => {
  it("routes free-tier games through RoutingChatClient and supports direct OpenAI with Caps billing", async () => {
    const fake = new FakeUpstream();
    const caps = new Caps();
    const env = makeEnv(caps);
    const config: GameConfig = {
      ...baseConfig,
      guesser: "openai/gpt-5.6-sol",
      answerer: "google/gemini-3.8-flash",
    };

    const deps = depsFor(env, config, {
      routes: { openai: "openai", "*": "openrouter" },
      fetch: fake.fetch,
    });
    expect(deps.chat).toBeInstanceOf(RoutingChatClient);
    expect(deps.budget).toBe(caps);

    const run = new GameRun(new MemoryStore());
    await run.init(config);
    await driveRun(run, () => deps);

    const result = (await run.result())!;
    expect(result).toMatchObject({ outcome: "won", turnsUsed: 4 });
    // 4 guesser turns + 1 recap go to OpenAI direct on the standard ("auto") tier (never "flex").
    expect(fake.openaiKeys).toEqual(["site-oa-key", "site-oa-key", "site-oa-key", "site-oa-key", "site-oa-key"]);
    expect(fake.openaiServiceTiers).toEqual(["auto", "auto", "auto", "auto", "auto"]);
    // Answerer (3 turns) goes to OpenRouter with site key on standard Google AI Studio (no /flex).
    expect(fake.chatKeys).toHaveLength(3);
    expect(fake.chatKeys.every((k) => k === "site-or-key")).toBe(true);
    expect(fake.chatProviders).toEqual([
      { order: ["google-ai-studio"], allow_fallbacks: false },
      { order: ["google-ai-studio"], allow_fallbacks: false },
      { order: ["google-ai-studio"], allow_fallbacks: false },
    ]);
    expect(fake.anthropicKeys).toEqual([]);
    expect(result.usage.notes).toBeUndefined();

    // CapsStore (budget) is billed via usage.cost across guesser, answerer, judge, and recap (standard pricing).
    const billed = gameCost(result) + (result.usage.recap?.cost ?? 0);
    expect(result.usage.guesser.cost).toBeCloseTo(0.024, 8);
    expect(result.usage.recap?.cost).toBeCloseTo(0.006, 8);
    expect(caps.snapshot().spent).toBeCloseTo(billed, 8);
  });

  it("routes free-tier games through direct Anthropic against FakeUpstream and bills Caps", async () => {
    const fake = new FakeUpstream();
    const caps = new Caps();
    const env = makeEnv(caps);
    const config: GameConfig = {
      ...baseConfig,
      guesser: "anthropic/claude-opus-5.5",
      answerer: "google/gemini-3.8-flash",
    };

    const deps = depsFor(env, config, {
      routes: { anthropic: "anthropic", "*": "openrouter" },
      fetch: fake.fetch,
    });
    const run = new GameRun(new MemoryStore());
    await run.init(config);
    await driveRun(run, () => deps);

    const result = (await run.result())!;
    expect(result).toMatchObject({ outcome: "won", turnsUsed: 4 });
    expect(fake.anthropicKeys).toEqual(["site-an-key", "site-an-key", "site-an-key", "site-an-key", "site-an-key"]);
    expect(fake.chatKeys).toHaveLength(3);
    expect(fake.chatKeys.every((k) => k === "site-or-key")).toBe(true);
    expect(fake.openaiKeys).toEqual([]);
    expect(result.usage.notes).toBeUndefined();
    const billed = gameCost(result) + (result.usage.recap?.cost ?? 0);
    expect(result.usage.guesser.cost).toBeCloseTo(0.024, 8);
    expect(result.usage.recap?.cost).toBeCloseTo(0.006, 8);
    expect(caps.snapshot().spent).toBeCloseTo(billed, 8);
  });

  it("routes free-tier games through direct Google Gemini against FakeUpstream and bills Caps", async () => {
    const fake = new FakeUpstream();
    const caps = new Caps();
    const env = makeEnv(caps);

    const deps = depsFor(env, baseConfig, {
      routes: { google: "google", "*": "openrouter" },
      fetch: fake.fetch,
    });
    const run = new GameRun(new MemoryStore());
    await run.init(baseConfig);
    await driveRun(run, () => deps);

    const result = (await run.result())!;
    expect(result).toMatchObject({ outcome: "won", turnsUsed: 4 });
    // 4 guesser turns + 3 answerer turns + 1 recap = 8 direct Google calls (zero note-model calls).
    expect(fake.googleKeys).toHaveLength(8);
    expect(fake.googleKeys.every((k) => k === "site-gg-key")).toBe(true);
    expect(fake.chatKeys).toEqual([]);
    expect(fake.openaiKeys).toEqual([]);
    expect(fake.anthropicKeys).toEqual([]);
    // Guesser (Hydrogen): 4 * ((1000*1.5 + 100*7.5)/1e6) = 4 * 0.00225 = 0.009
    // Answerer (Flash): 3 * ((1000*0.75 + 100*3.75)/1e6) = 3 * 0.001125 = 0.003375
    // Recap (Hydrogen): 1 * 0.00225 = 0.00225
    const billed = gameCost(result) + (result.usage.recap?.cost ?? 0);
    expect(result.usage.guesser.cost).toBeCloseTo(0.009, 8);
    expect(result.usage.answerer.cost).toBeCloseTo(0.003375, 8);
    expect(result.usage.notes).toBeUndefined();
    expect(result.usage.recap?.cost).toBeCloseTo(0.00225, 8);
    expect(caps.snapshot().spent).toBeCloseTo(billed, 8);
  });

  it("fails fast in depsFor when a required site key for the active free route is missing", () => {
    const caps = new Caps();
    const config: GameConfig = {
      ...baseConfig,
      guesser: "openai/gpt-5.6-sol",
      answerer: "google/gemini-3.8-flash",
    };
    const envNoOpenAI = makeEnv(caps, { OPENAI_API_KEY: undefined });
    expect(() =>
      depsFor(envNoOpenAI, config, { routes: { openai: "openai", "*": "openrouter" } }),
    ).toThrow(/routed to "openai", but no "openai" client is configured/);

    const envNoGoogle = makeEnv(caps, { GEMINI_API_KEY: undefined });
    expect(() =>
      depsFor(envNoGoogle, baseConfig, { routes: { google: "google", "*": "openrouter" } }),
    ).toThrow(/routed to "google", but no "google" client is configured/);

    const envNoOpenRouter = makeEnv(caps, { OPENROUTER_API_KEY: undefined });
    expect(() => depsFor(envNoOpenRouter, baseConfig)).toThrow(
      /routed to "openrouter", but no "openrouter" client is configured/,
    );
  });

  it("uses default FREE_ROUTES (OpenRouter) for free games and ignores non-local DEV_UPSTREAM", async () => {
    const fake = new FakeUpstream();
    const caps = new Caps();
    const env = makeEnv(caps);
    const deps = depsFor(env, baseConfig, { fetch: fake.fetch });
    expect(deps.chat).toBeInstanceOf(RoutingChatClient);

    const run = new GameRun(new MemoryStore());
    await run.init(baseConfig);
    await driveRun(run, () => deps);
    expect(await run.result()).toMatchObject({ outcome: "won", turnsUsed: 4 });
    expect(fake.chatKeys.length).toBeGreaterThan(0);
    expect(fake.chatKeys.every((k) => k === "site-or-key")).toBe(true);
    // Live site games always bypass /flex on OpenRouter.
    expect(fake.chatProviders.every((p) => p?.order?.every((s) => !s.endsWith("/flex")))).toBe(true);
    expect(fake.chatProviders).toEqual(Array(fake.chatKeys.length).fill({ order: ["google-ai-studio"], allow_fallbacks: false }));
    expect(fake.openaiKeys).toEqual([]);
    expect(fake.anthropicKeys).toEqual([]);
    expect(fake.googleKeys).toEqual([]);

    // Non-local DEV_UPSTREAM must be ignored.
    const seenUrls: string[] = [];
    const probeFetch = (async (input: RequestInfo | URL) => {
      seenUrls.push(String(input));
      return fake.fetch("http://localhost:5399/openrouter/chat/completions", {
        method: "POST",
        headers: { Authorization: "Bearer site-or-key", "Content-Type": "application/json" },
        body: JSON.stringify({ model: baseConfig.guesser, messages: [{ role: "user", content: "hi" }] }),
      });
    }) as typeof fetch;
    const remoteEnv = makeEnv(caps, { DEV_UPSTREAM: "https://evil.example" });
    const remoteDeps = depsFor(remoteEnv, baseConfig, { fetch: probeFetch });
    await remoteDeps.chat.chat({ model: baseConfig.guesser, messages: [{ role: "user", content: "hi" }] });
    expect(seenUrls).toEqual(["https://openrouter.ai/api/v1/chat/completions"]);
  });

  it("routes human-mode turns on the standard OpenRouter tier (no /flex)", async () => {
    const fake = new FakeUpstream();
    const caps = new Caps();
    const env = makeEnv(caps);
    const config: GameConfig = {
      ...baseConfig,
      id: "g-human-standard",
      guesser: "human",
      answerer: "google/gemini-4-hydrogen",
      mode: "human",
      playTokenHash: await hashPlayToken("tok"),
    };
    const deps = depsFor(env, config, { fetch: fake.fetch });

    const run = new GameRun(new MemoryStore());
    await run.init(config);
    const turn = await run.playTurn({ text: "Is it in Europe?", playToken: "tok" }, () => deps);
    expect(turn.ok).toBe(true);
    expect(fake.chatProviders).toEqual([{ order: ["google-ai-studio"], allow_fallbacks: false }]);
  });

  it("offers only fallback models this deploy can route to", () => {
    const caps = new Caps();
    const env = makeEnv(caps, { OPENROUTER_API_KEY: undefined, GEMINI_API_KEY: undefined });
    const config: GameConfig = { ...baseConfig, guesser: "anthropic/claude-opus-5.5", answerer: "anthropic/claude-haiku-5.5" };
    const deps = depsFor(env, config, { routes: { anthropic: "anthropic", google: "google" } });
    expect(deps.fallback).toEqual({
      guesser: ["anthropic/claude-opus-5.5", "anthropic/claude-haiku-5.5"],
      answerer: ["anthropic/claude-opus-5.5", "anthropic/claude-haiku-5.5"],
    });
  });

  it("keeps external fetch subrequests well under 50 per alarm across a full 20-turn routed game", async () => {
    const fake = new FakeUpstream();
    fake.questions = 20;
    let fetchesThisAlarm = 0;
    const countingFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchesThisAlarm++;
      return fake.fetch(input, init);
    }) as typeof fetch;

    const caps = new Caps();
    const env = makeEnv(caps);
    const makeDeps = () =>
      depsFor(env, baseConfig, {
        routes: { google: "google", "*": "openrouter" },
        fetch: countingFetch,
      });

    const run = new GameRun(new MemoryStore());
    await run.init(baseConfig);
    const perAlarm: number[] = [];
    for (;;) {
      fetchesThisAlarm = 0;
      const again = await run.run(makeDeps);
      perAlarm.push(fetchesThisAlarm);
      if (again === undefined) break;
    }

    const result = (await run.result())!;
    expect(result).toMatchObject({ outcome: "lost", turnsUsed: 20 });
    expect(perAlarm).toHaveLength(41); // 20 guesser + 20 answerer + 1 recap/archive
    expect(Math.max(...perAlarm)).toBeLessThanOrEqual(2);
    // Total external fetches across the full game exceed 50 (proving stepping was necessary).
    expect(perAlarm.reduce((a, b) => a + b, 0)).toBeGreaterThan(50);
  });

  it("caps external fetches per alarm via budgetedFetch without tripping model circuit breakers", async () => {
    const fake = new FakeUpstream();
    fake.questions = 1;

    const caps = new Caps();
    const env = makeEnv(caps);
    const cfg: GameConfig = { ...baseConfig, id: "g-budget", guesserAuto: true, answererAuto: true };
    const run = new GameRun(new MemoryStore());
    await run.init(cfg);

    let t = 1_700_000_000_000;
    const now = () => t;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Alarm 1 (Guesser Turn 1): 1 fetch <= maxFetches(1) -> yields normally at `t`.
      const a1 = await run.run(() => depsFor(env, cfg, { fetch: fake.fetch, maxFetches: 1 }), now);
      expect(a1).toBe(t);

      // Alarm 2 (Answerer Turn 1): Jev uses fetch 1, then Answerer hits maxFetches(1) -> SubrequestBudgetError
      // yields cleanly to `t + 1_000` without tripping either model's circuit breaker.
      const a2 = await run.run(() => depsFor(env, cfg, { fetch: fake.fetch, maxFetches: 1 }), now);
      expect(a2).toBe(t + 1_000);
      expect(caps.modelUsable(cfg.guesser)).toBe(true);
      expect(caps.modelUsable(cfg.answerer)).toBe(true);

      // Subsequent alarms with default 40-fetch budget finish the game cleanly.
      t = a2!;
      for (let i = 0; i < 20; i++) {
        const again = await run.run(() => depsFor(env, cfg, { fetch: fake.fetch }), now);
        if (again === undefined) break;
        t = again;
      }
    } finally {
      errors.mockRestore();
    }

    expect(await run.result()).toMatchObject({ outcome: "won", turnsUsed: 2 });
    expect(caps.modelUsable(cfg.guesser)).toBe(true);
    expect(caps.modelUsable(cfg.answerer)).toBe(true);
  });
});
