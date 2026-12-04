import { describe, expect, it } from "vitest";
import { OpenRouterClient } from "../src/engine/openrouter";
import { RoutingChatClient } from "../src/engine/router";
import { gameCost } from "../src/engine/scoring";
import { Caps } from "../src/relay/caps";
import { type WorkerDepsEnv, depsFor } from "../src/server/deps";
import { type GameConfig, GameRun } from "../src/server/runner";
import { FakeUpstream } from "./fake-upstream";
import { MemoryStore } from "./helpers";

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
  payer: { kind: "free", visitor: "ip" },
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
  it("routes user-key games strictly to OpenRouter with userKey, never touching RoutingChatClient or site keys", async () => {
    const fake = new FakeUpstream();
    const userKey = "sk-or-v1-fake-user-1";
    fake.keys.set(userKey, { status: "ok", limit: 2, expiresAt: null, userId: "u1" });
    const caps = new Caps();
    const env = makeEnv(caps);
    const config: GameConfig = {
      ...baseConfig,
      guesser: "openai/gpt-5.6-sol",
      answerer: "anthropic/claude-opus-5.5",
      payer: { kind: "user", owner: "owner-1" },
    };

    expect(depsFor(env, config, undefined, { fetch: fake.fetch })).toBeNull();

    const deps = depsFor(env, config, userKey, {
      // Even if free routes point directly to OpenAI, Anthropic, and Google, user games ignore them.
      routes: { openai: "openai", anthropic: "anthropic", google: "google", "*": "openrouter" },
      fetch: fake.fetch,
    })!;
    expect(deps.chat).toBeInstanceOf(OpenRouterClient);
    expect(deps.budget).toBeUndefined();

    const run = new GameRun(new MemoryStore());
    await run.init(config);
    await run.run(() => deps);

    const result = (await run.result())!;
    expect(result).toMatchObject({ outcome: "won", turnsUsed: 4 });
    expect(fake.chatKeys.length).toBeGreaterThan(0);
    expect(fake.chatKeys.every((k) => k === userKey)).toBe(true);
    expect(fake.openaiKeys).toEqual([]);
    expect(fake.anthropicKeys).toEqual([]);
    expect(fake.googleKeys).toEqual([]);
    expect(caps.snapshot().spent).toBe(0);
  });

  it("routes free-tier games through RoutingChatClient and supports direct OpenAI with Caps billing", async () => {
    const fake = new FakeUpstream();
    const caps = new Caps();
    const env = makeEnv(caps);
    const config: GameConfig = {
      ...baseConfig,
      guesser: "openai/gpt-5.6-sol",
      answerer: "google/gemini-3.8-flash",
      payer: { kind: "free", visitor: "ip" },
    };

    const deps = depsFor(env, config, undefined, {
      routes: { openai: "openai", "*": "openrouter" },
      fetch: fake.fetch,
    })!;
    expect(deps.chat).toBeInstanceOf(RoutingChatClient);
    expect(deps.budget).toBe(caps);

    const run = new GameRun(new MemoryStore());
    await run.init(config);
    await run.run(() => deps);

    const result = (await run.result())!;
    expect(result).toMatchObject({ outcome: "won", turnsUsed: 4 });
    // 4 guesser turns + 1 recap go to OpenAI direct.
    expect(fake.openaiKeys).toEqual(["site-oa-key", "site-oa-key", "site-oa-key", "site-oa-key", "site-oa-key"]);
    // Answerer (3 turns) goes to OpenRouter with site key (zero note-model calls).
    expect(fake.chatKeys).toHaveLength(3);
    expect(fake.chatKeys.every((k) => k === "site-or-key")).toBe(true);
    expect(fake.anthropicKeys).toEqual([]);
    expect(result.usage.notes).toBeUndefined();

    // CapsStore (budget) is billed via usage.cost across guesser, answerer, judge, and recap.
    const billed = gameCost(result) + (result.usage.recap?.cost ?? 0);
    expect(result.usage.guesser.cost).toBeCloseTo(0.012, 8);
    expect(result.usage.recap?.cost).toBeCloseTo(0.003, 8);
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
      payer: { kind: "free", visitor: "ip" },
    };

    const deps = depsFor(env, config, undefined, {
      routes: { anthropic: "anthropic", "*": "openrouter" },
      fetch: fake.fetch,
    })!;
    const run = new GameRun(new MemoryStore());
    await run.init(config);
    await run.run(() => deps);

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

    const deps = depsFor(env, baseConfig, undefined, {
      routes: { google: "google", "*": "openrouter" },
      fetch: fake.fetch,
    })!;
    const run = new GameRun(new MemoryStore());
    await run.init(baseConfig);
    await run.run(() => deps);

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
      payer: { kind: "free", visitor: "ip" },
    };
    const envNoOpenAI = makeEnv(caps, { OPENAI_API_KEY: undefined });
    expect(() =>
      depsFor(envNoOpenAI, config, undefined, { routes: { openai: "openai", "*": "openrouter" } }),
    ).toThrow(/routed to "openai", but no "openai" client is configured/);

    const envNoGoogle = makeEnv(caps, { GEMINI_API_KEY: undefined });
    expect(() =>
      depsFor(envNoGoogle, baseConfig, undefined, { routes: { google: "google", "*": "openrouter" } }),
    ).toThrow(/routed to "google", but no "google" client is configured/);

    const envNoOpenRouter = makeEnv(caps, { OPENROUTER_API_KEY: undefined });
    expect(() => depsFor(envNoOpenRouter, baseConfig, undefined)).toThrow(
      /routed to "openrouter", but no "openrouter" client is configured/,
    );
  });

  it("uses default FREE_ROUTES (OpenRouter) for free games and ignores non-local DEV_UPSTREAM", async () => {
    const fake = new FakeUpstream();
    const caps = new Caps();
    const env = makeEnv(caps);
    const deps = depsFor(env, baseConfig, undefined, { fetch: fake.fetch })!;
    expect(deps.chat).toBeInstanceOf(RoutingChatClient);

    const run = new GameRun(new MemoryStore());
    await run.init(baseConfig);
    await run.run(() => deps);
    expect(await run.result()).toMatchObject({ outcome: "won", turnsUsed: 4 });
    expect(fake.chatKeys.length).toBeGreaterThan(0);
    expect(fake.chatKeys.every((k) => k === "site-or-key")).toBe(true);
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
    const remoteDeps = depsFor(remoteEnv, baseConfig, undefined, { fetch: probeFetch })!;
    await remoteDeps.chat.chat({ model: baseConfig.guesser, messages: [{ role: "user", content: "hi" }] });
    expect(seenUrls).toEqual(["https://openrouter.ai/api/v1/chat/completions"]);
  });

  it("offers free games only fallback models this deploy can route to, and none to user-key games", () => {
    const caps = new Caps();
    const env = makeEnv(caps, { OPENROUTER_API_KEY: undefined, GEMINI_API_KEY: undefined });
    const config: GameConfig = { ...baseConfig, guesser: "anthropic/claude-opus-5.5", answerer: "anthropic/claude-haiku-5.5" };
    const deps = depsFor(env, config, undefined, { routes: { anthropic: "anthropic", google: "google" } })!;
    expect(deps.fallback).toEqual({
      guesser: ["anthropic/claude-opus-5.5", "anthropic/claude-haiku-5.5"],
      answerer: ["anthropic/claude-haiku-5.5"],
    });
    const user = depsFor(env, { ...config, payer: { kind: "user", owner: "o" } }, "sk-or-v1-x")!;
    expect(user.fallback).toBeUndefined();
  });
});
