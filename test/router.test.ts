import { describe, expect, it } from "vitest";
import { type ChatClient, type ChatRequest, type ChatResponse, InfraError, type RetryInfo } from "../src/engine/chat";
import { FREE_ROUTES, MODELS, calculateCost, directSpecFor } from "../src/engine/models";
import { type RouteTable, RoutingChatClient, parseRouteOverrides, resolveProvider } from "../src/engine/router";
import { reply } from "./helpers";

function spyClient(tag: string) {
  const seen: Array<{ req: ChatRequest; signal?: AbortSignal; onRetry?: (r: RetryInfo) => void }> = [];
  const client: ChatClient = {
    async chat(req, signal, onRetry): Promise<ChatResponse> {
      seen.push({ req, signal, onRetry });
      return reply(tag);
    },
  };
  return { client, seen };
}

describe("resolveProvider", () => {
  it("resolves in exact > vendor > * precedence order", () => {
    const routes: RouteTable = {
      "*": "openrouter",
      openai: "openai",
      "openai/gpt-5.6-luna": "openrouter",
      anthropic: "anthropic",
      google: "google",
    };
    expect(resolveProvider("openai/gpt-5.6-luna", routes)).toBe("openrouter");
    expect(resolveProvider("openai/gpt-5.6-sol", routes)).toBe("openai");
    expect(resolveProvider("anthropic/claude-opus-5.5", routes)).toBe("anthropic");
    expect(resolveProvider("google/gemini-3.8-flash", routes)).toBe("google");
    expect(resolveProvider("other/model", routes)).toBe("openrouter");
  });

  it("throws when no route matches and ignores Object.prototype keys", () => {
    expect(() => resolveProvider("google/gemini-3.8-flash", { openai: "openai" })).toThrow(/google\/gemini-3\.8-flash/);
    expect(() => resolveProvider("toString", {})).toThrow(/no route/);
    expect(() => resolveProvider("constructor/foo", {})).toThrow(/no route/);
  });
});

describe("parseRouteOverrides", () => {
  const base: RouteTable = { openai: "openai", anthropic: "anthropic", google: "google" };

  it("replaces base when given a bare provider name", () => {
    expect(parseRouteOverrides("openrouter", base)).toEqual({ "*": "openrouter" });
    expect(parseRouteOverrides("  openai ", base)).toEqual({ "*": "openai" });
    expect(parseRouteOverrides("anthropic", base)).toEqual({ "*": "anthropic" });
    expect(parseRouteOverrides("google", base)).toEqual({ "*": "google" });
  });

  it("merges comma-separated key=provider overrides over base without mutating it", () => {
    const before = { ...base };
    const merged = parseRouteOverrides("openai=openrouter, google=openrouter, anthropic/claude-haiku-5.5=openrouter", base);
    expect(merged).toEqual({
      openai: "openrouter",
      anthropic: "anthropic",
      google: "openrouter",
      "anthropic/claude-haiku-5.5": "openrouter",
    });
    expect(base).toEqual(before);

    expect(parseRouteOverrides("*=openrouter", base)).toEqual({ ...base, "*": "openrouter" });
  });

  it("rejects malformed overrides and unknown providers", () => {
    for (const bad of ["", "   ", "vertex", "bogus", "openai=vertex", "openai=", "=openrouter", "openai=openrouter,", "openai=openrouter,anthropic", "a=b=openrouter"]) {
      expect(() => parseRouteOverrides(bad, base), `expected "${bad}" to throw`).toThrow();
    }
  });
});

describe("RoutingChatClient", () => {
  const routes: RouteTable = {
    openai: "openai",
    anthropic: "anthropic",
    google: "google",
  };

  it("routes calls to the matching provider client and forwards signal and onRetry", async () => {
    const oa = spyClient("from-openai");
    const an = spyClient("from-anthropic");
    const gg = spyClient("from-google");
    const or = spyClient("from-openrouter");
    const router = new RoutingChatClient(
      { ...routes, "*": "openrouter" },
      { openai: oa.client, anthropic: an.client, google: gg.client, openrouter: or.client },
    );
    router.assertReady(["openai/gpt-5.6-sol", "anthropic/claude-opus-5.5", "google/gemini-3.8-flash", "other/model"]);

    const ctrl = new AbortController();
    const onRetry = () => {};
    expect((await router.chat({ model: "openai/gpt-5.6-sol", messages: [] }, ctrl.signal, onRetry)).message.content).toBe("from-openai");
    expect((await router.chat({ model: "anthropic/claude-haiku-5.5", messages: [] })).message.content).toBe("from-anthropic");
    expect((await router.chat({ model: "google/gemini-4-neon", messages: [] })).message.content).toBe("from-google");
    expect((await router.chat({ model: "other/model", messages: [] })).message.content).toBe("from-openrouter");
    expect(oa.seen[0]!.signal).toBe(ctrl.signal);
    expect(oa.seen[0]!.onRetry).toBe(onRetry);
    expect(an.seen).toHaveLength(1);
    expect(gg.seen).toHaveLength(1);
    expect(or.seen).toHaveLength(1);
  });

  it("assertReady fails fast on missing client, unmatched route, or missing/mismatched DirectSpec", () => {
    const or = spyClient("or").client;
    const oa = spyClient("oa").client;
    const gg = spyClient("gg").client;

    // Missing client
    expect(() => new RoutingChatClient(routes, { openrouter: or }).assertReady(["openai/gpt-5.6-sol"])).toThrow(/openai\/gpt-5\.6-sol.*openai/);
    expect(() => new RoutingChatClient(routes, { openrouter: or }).assertReady(["google/gemini-3.8-flash"])).toThrow(/google\/gemini-3\.8-flash.*google/);

    // Unmatched route
    expect(() => new RoutingChatClient({ openai: "openai" }, { openai: oa }).assertReady(["google/gemini-3.8-flash"])).toThrow(/google\/gemini-3\.8-flash/);

    // Missing DirectSpec (unknown model)
    expect(() => new RoutingChatClient({ openai: "openai" }, { openai: oa }).assertReady(["openai/nonexistent"])).toThrow(/openai\/nonexistent.*openai/);
    expect(() => new RoutingChatClient({ google: "google" }, { google: gg }).assertReady(["google/nonexistent"])).toThrow(/google\/nonexistent.*google/);

    // Mismatched DirectSpec (Anthropic or Google model routed to direct OpenAI, or OpenAI routed to Google)
    expect(() => new RoutingChatClient({ anthropic: "openai" }, { openai: oa }).assertReady(["anthropic/claude-opus-5.5"])).toThrow(/anthropic\/claude-opus-5\.5.*openai/);
    expect(() => new RoutingChatClient({ google: "openai" }, { openai: oa }).assertReady(["google/gemini-3.8-flash"])).toThrow(/google\/gemini-3\.8-flash.*openai/);
    expect(() => new RoutingChatClient({ openai: "google" }, { google: gg }).assertReady(["openai/gpt-5.6-sol"])).toThrow(/openai\/gpt-5\.6-sol.*google/);
  });

  it("chat throws InfraError when provider is unconfigured or unrouted", () => {
    const or = spyClient("or").client;
    const missingClient = new RoutingChatClient(routes, { openrouter: or });
    expect(() => missingClient.chat({ model: "openai/gpt-5.6-sol", messages: [] })).toThrow(InfraError);

    const missingRoute = new RoutingChatClient({ openai: "openai" }, { openrouter: or });
    expect(() => missingRoute.chat({ model: "google/gemini-3.8-flash", messages: [] })).toThrow(InfraError);
  });
});

describe("MODELS direct specs & pricing", () => {
  it("attaches valid non-negative DirectSpec to every openai, anthropic, and google model", () => {
    const directEntries = MODELS.filter((m) => m.id.startsWith("openai/") || m.id.startsWith("anthropic/") || m.id.startsWith("google/"));
    expect(directEntries.length).toBeGreaterThanOrEqual(7);
    for (const m of directEntries) {
      const spec = directSpecFor(m.id);
      expect(spec, `missing DirectSpec for ${m.id}`).toBeDefined();
      const vendor = m.id.split("/")[0];
      expect(spec!.provider).toBe(vendor);
      expect(spec!.model.length).toBeGreaterThan(0);
      expect(spec!.pricing.inputPerM).toBeGreaterThanOrEqual(0);
      expect(spec!.pricing.cachedInputPerM).toBeGreaterThanOrEqual(0);
      expect(spec!.pricing.outputPerM).toBeGreaterThanOrEqual(0);
      if (spec!.pricing.cacheWritePerM !== undefined) expect(spec!.pricing.cacheWritePerM).toBeGreaterThanOrEqual(0);
      if (spec!.pricing.flexMultiplier !== undefined) expect(spec!.pricing.flexMultiplier).toBeGreaterThan(0);
    }

    expect(FREE_ROUTES).toEqual({ "*": "openrouter" });
  });

  it("calculates cost with uncached input, cached input, cache write, and flex multiplier", () => {
    const sol = directSpecFor("openai/gpt-5.6-sol")!.pricing;
    // Standard: 200k uncached * $4/M + 800k cached * $0.40/M + 100k out * $20/M = 0.8 + 0.32 + 2.0 = $3.12
    expect(calculateCost(sol, { input: 200_000, cachedInput: 800_000, output: 100_000 })).toBeCloseTo(3.12, 10);
    // Flex (0.5x): $1.56
    expect(calculateCost(sol, { input: 200_000, cachedInput: 800_000, output: 100_000, flex: true })).toBeCloseTo(1.56, 10);

    const opus = directSpecFor("anthropic/claude-opus-5.5")!.pricing;
    // 100k uncached * $4/M + 500k cached * $0.20/M + 200k write * $5/M + 50k out * $20/M = 0.4 + 0.1 + 1.0 + 1.0 = $2.50
    expect(calculateCost(opus, { input: 100_000, cachedInput: 500_000, cacheWrite: 200_000, output: 50_000 })).toBeCloseTo(2.5, 10);
    // No flexMultiplier on Anthropic: flex flag leaves cost unchanged
    expect(calculateCost(opus, { input: 100_000, cachedInput: 500_000, cacheWrite: 200_000, output: 50_000, flex: true })).toBeCloseTo(2.5, 10);

    // Omitted cacheWritePerM falls back to inputPerM; zero/negative tokens clamp to 0
    expect(calculateCost({ inputPerM: 2, cachedInputPerM: 0.2, outputPerM: 10 }, { input: 0, cacheWrite: 500_000, output: 0 })).toBeCloseTo(1, 10);
    expect(calculateCost(sol, { input: -50, cachedInput: 0, output: 0 })).toBe(0);
  });
});
