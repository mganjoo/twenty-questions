import { describe, expect, it } from "vitest";
import { AnthropicClient } from "../src/engine/anthropic";
import { InfraError, KeyError, ModelError, REASONING_EFFORTS, type RetryInfo, UnavailableError, retryAfterMs } from "../src/engine/chat";
import { GoogleClient } from "../src/engine/google";
import { LlmGuesser } from "../src/engine/guesser";
import { OpenAIClient } from "../src/engine/openai";
import { DEFAULT_OPENROUTER_MAX_TOKENS, DISABLED_OPENROUTER_PLUGINS, OpenRouterClient, buildBody } from "../src/engine/openrouter";
import { providerFor } from "../src/engine/providers";

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const completion = {
  choices: [{ finish_reason: "stop", message: { content: "Yes", reasoning: "thinking" } }],
  usage: { prompt_tokens: 50, completion_tokens: 2, cost: 0.0004, prompt_tokens_details: { cached_tokens: 40 } },
};

const fakeFetch = (responses: Array<Response | Error>) => {
  const sent: RequestInit[] = [];
  const fn = (async (_url: string, init: RequestInit) => {
    sent.push(init);
    const r = responses.shift()!;
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof fetch;
  return { fn, sent };
};

const client = (fn: typeof fetch) => new OpenRouterClient({ apiKey: "k", fetch: fn, retries: 2 });
const req = { model: "openai/gpt-5.6-luna", messages: [{ role: "user" as const, content: "hi" }] };
const googleReq = { model: "google/gemini-4-neon", messages: [{ role: "user" as const, content: "hi" }] };

describe("OpenRouterClient", () => {
  it("returns the message, reasoning, real cost, and pins first-party provider", async () => {
    const { fn, sent } = fakeFetch([ok(completion)]);
    const r = await client(fn).chat(req);
    expect(r.message).toMatchObject({ content: "Yes", reasoning: "thinking" });
    expect(r.usage).toMatchObject({ promptTokens: 50, cachedTokens: 40, cost: 0.0004 });
    expect(new Headers(sent[0]!.headers).get("authorization")).toBe("Bearer k");
    expect(JSON.parse(sent[0]!.body as string).provider).toEqual({ order: ["openai/flex", "openai"], allow_fallbacks: false });
    expect(JSON.parse(sent[0]!.body as string).max_tokens).toBe(DEFAULT_OPENROUTER_MAX_TOKENS);
    expect(JSON.parse(sent[0]!.body as string).plugins).toEqual(DISABLED_OPENROUTER_PLUGINS);
  });

  it("fails closed with a non-zero cost estimate if OpenRouter omits usage.cost", async () => {
    const noCost = {
      choices: [{ finish_reason: "stop", message: { content: "Yes" } }],
      usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 0 } },
    };
    const rKnown = await client(fakeFetch([ok(noCost)]).fn).chat(req);
    expect(rKnown.usage.cost).toBeGreaterThan(0);
    const rUnknown = await client(fakeFetch([ok(noCost)]).fn).chat(googleReq);
    expect(rUnknown.usage.cost).toBeGreaterThanOrEqual(0.001);
  });

  it("reads BYOK upstream cost", async () => {
    const byok = (usage: Record<string, unknown>) => ({
      choices: [{ finish_reason: "stop", message: { content: "Yes" } }],
      usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 0 }, ...usage },
    });
    const zeroCost = await client(fakeFetch([ok(byok({ cost: 0, cost_details: { upstream_inference_cost: 0.0123 } }))]).fn).chat(req);
    expect(zeroCost.usage.cost).toBe(0.0123);
    const withFee = await client(
      fakeFetch([ok(byok({ cost: 0.0005, is_byok: true, cost_details: { upstream_inference_cost: 0.01 } }))]).fn,
    ).chat(req);
    expect(withFee.usage.cost).toBeCloseTo(0.0105, 10);
    const notByok = await client(
      fakeFetch([ok(byok({ cost: 0.0004, cost_details: { upstream_inference_cost: 0.0003 } }))]).fn,
    ).chat(req);
    expect(notByok.usage.cost).toBe(0.0004);
    const noDetails = await client(fakeFetch([ok(byok({ cost: 0 }))]).fn).chat(req);
    expect(noDetails.usage.cost).toBeGreaterThan(0);
    const unknownModel = await client(fakeFetch([ok(byok({ cost: 0, cost_details: { upstream_inference_cost: null } }))]).fn).chat(googleReq);
    expect(unknownModel.usage.cost).toBeGreaterThanOrEqual(0.001);
  });

  it("retries rate limits and network errors", async () => {
    const { fn } = fakeFetch([new Response("slow down", { status: 429 }), new TypeError("socket hang up"), ok(completion)]);
    expect((await client(fn).chat(req)).message.content).toBe("Yes");
  }, 20_000);

  it("moves a rate-limited flex call to the standard tier straight away", async () => {
    const { fn, sent } = fakeFetch([new Response("temporarily rate-limited upstream", { status: 429 }), ok(completion)]);
    const started = Date.now();
    expect((await client(fn).chat(googleReq)).message.content).toBe("Yes");
    expect(Date.now() - started).toBeLessThan(500);
    const orders = sent.map((s) => JSON.parse(s.body as string).provider);
    expect(orders).toEqual([
      { order: ["google-ai-studio/flex", "google-ai-studio"], allow_fallbacks: false },
      { order: ["google-ai-studio"], allow_fallbacks: false },
    ]);
  });

  it("does the same for a 429 inside a 200 response", async () => {
    const { fn, sent } = fakeFetch([ok({ error: { code: 429, message: "rate-limited" } }), ok(completion)]);
    await client(fn).chat(req);
    expect(JSON.parse(sent[0]!.body as string).provider.order).toEqual(["openai/flex", "openai"]);
    expect(JSON.parse(sent[1]!.body as string).provider.order).toEqual(["openai"]);
  });

  it("skips flex slugs when tier: 'standard' is requested", async () => {
    const g = fakeFetch([ok(completion)]);
    await client(g.fn).chat({ ...googleReq, tier: "standard" });
    expect(JSON.parse(g.sent[0]!.body as string).provider).toEqual({ order: ["google-ai-studio"], allow_fallbacks: false });

    const o = fakeFetch([ok(completion)]);
    await client(o.fn).chat({ ...req, tier: "standard" });
    expect(JSON.parse(o.sent[0]!.body as string).provider).toEqual({ order: ["openai"], allow_fallbacks: false });
  });

  it("keeps the tiers for other errors and keeps standard on a standard 429", async () => {
    const tiers = { order: ["google-ai-studio/flex", "google-ai-studio"], allow_fallbacks: false };
    const flex503 = fakeFetch([new Response("down", { status: 503 }), ok(completion)]);
    await client(flex503.fn).chat(googleReq);
    expect(flex503.sent.map((s) => JSON.parse(s.body as string).provider)).toEqual([tiers, tiers]);

    const standard = { order: ["google-ai-studio"], allow_fallbacks: false };
    const std429 = fakeFetch([0, 1, 2].map(() => new Response("slow down", { status: 429 })));
    await expect(client(std429.fn).chat({ ...googleReq, tier: "standard" })).rejects.toBeInstanceOf(InfraError);
    expect(std429.sent.map((s) => JSON.parse(s.body as string).provider)).toEqual([standard, standard, standard]);

    const both429 = fakeFetch([0, 1, 2].map(() => new Response("slow down", { status: 429 })));
    await expect(client(both429.fn).chat(googleReq)).rejects.toBeInstanceOf(InfraError);
    expect(both429.sent.map((s) => JSON.parse(s.body as string).provider.order)).toEqual([tiers.order, ["google-ai-studio"], ["google-ai-studio"]]);
  }, 30_000);

  it("gives up as an infrastructure error, not a model error", async () => {
    const { fn } = fakeFetch([0, 1, 2].map(() => new Response("down", { status: 503 })));
    await expect(client(fn).chat(req)).rejects.toBeInstanceOf(InfraError);
  }, 20_000);

  it("treats bad requests and refusals as the model's fault", async () => {
    const bad = fakeFetch([new Response("bad tool", { status: 400 })]);
    await expect(client(bad.fn).chat(req)).rejects.toBeInstanceOf(ModelError);
    const refused = fakeFetch([ok({ choices: [{ finish_reason: "stop", native_finish_reason: "refusal", message: {} }] })]);
    await expect(client(refused.fn).chat(req)).rejects.toBeInstanceOf(ModelError);
  });
});

// A live game's client on a fake clock: sleeping moves the clock on, and each
// response takes no time.
function patient(responses: Array<Response | Error>, random = 0.5) {
  const { fn, sent } = fakeFetch(responses);
  let t = 0;
  const waits: number[] = [];
  const c = new OpenRouterClient({
    apiKey: "sk-secret",
    fetch: fn,
    patienceMs: 120_000,
    now: () => t,
    random: () => random,
    sleep: async (ms) => {
      waits.push(ms);
      t += ms;
    },
  });
  return { c, sent, waits, elapsed: () => t };
}
const down = (n: number, init: ResponseInit = { status: 503 }, body = "down") => Array.from({ length: n }, () => new Response(body, init));

describe("a live game's patience", () => {
  it("backs off 2, 4, 8, 16, then 30 s, for about two minutes, then gives up as unavailable", async () => {
    const p = patient(down(20));
    const e = await p.c.chat(req).catch((e) => e);
    expect(e).toBeInstanceOf(UnavailableError);
    expect(e).toBeInstanceOf(InfraError);
    expect(p.waits).toEqual([2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(p.elapsed()).toBe(120_000);
    expect(e.attempts).toHaveLength(8);
    expect(e.attempts[0]).toEqual({ status: "503", body: "down" });
  });

  it("jitters the waits and doesn't wait past the patience", async () => {
    const p = patient(down(20), 1);
    await p.c.chat(req).catch(() => {});
    expect(p.waits.slice(0, 4)).toEqual([2400, 4800, 9600, 19200]);
    expect(p.elapsed()).toBeLessThanOrEqual(120_000);
    const low = patient(down(20), 0);
    await low.c.chat(req).catch(() => {});
    expect(low.waits.slice(0, 2)).toEqual([1600, 3200]);
  });

  it("retries everything passing: rate limits, server and network errors, empty replies, 5xx provider errors", async () => {
    const p = patient([
      new Response("slow", { status: 429 }),
      new TypeError("socket hang up"),
      ok({ choices: [] }),
      ok({ error: { code: 502, message: "upstream" } }),
      ok({ error: { message: "no code" } }),
      ok(completion),
    ]);
    expect((await p.c.chat({ ...req, tier: "standard" })).message.content).toBe("Yes");
    expect(p.waits).toHaveLength(5);
  });

  it("honours Retry-After, capped at 30 s, and floors Retry-After: 0 at backoff", async () => {
    const p = patient([
      new Response("", { status: 429, headers: { "Retry-After": "0" } }),
      new Response("", { status: 429, headers: { "Retry-After": "7" } }),
      new Response("", { status: 503, headers: { "Retry-After": "300" } }),
      ok(completion),
    ]);
    await p.c.chat({ ...req, tier: "standard" });
    expect(p.waits).toEqual([2000, 7000, 30000]);
    expect(retryAfterMs("Wed, 21 Oct 2026 07:28:10 GMT", Date.parse("Wed, 21 Oct 2026 07:28:00 GMT"))).toBe(10_000);
    expect(retryAfterMs("soon", 0)).toBeNull();
    expect(retryAfterMs(null, 0)).toBeNull();
  });

  it("says before each wait that it's trying again", async () => {
    const seen: RetryInfo[] = [];
    const p = patient([...down(2), ok(completion)]);
    await p.c.chat(req, undefined, (r) => seen.push(r));
    expect(seen).toEqual([
      { attempt: 1, waitMs: 2000 },
      { attempt: 2, waitMs: 4000 },
    ]);
  });

  it("still moves a rate-limited flex call to standard at once", async () => {
    const p = patient([new Response("busy", { status: 429 }), ok(completion)]);
    await p.c.chat(req);
    expect(p.waits).toEqual([]);
    expect(JSON.parse(p.sent[1]!.body as string).provider.order).toEqual(["openai"]);
  });

  it("doesn't retry bad requests or key problems", async () => {
    const bad = patient([new Response("bad tool", { status: 400 })]);
    await expect(bad.c.chat(req)).rejects.toBeInstanceOf(ModelError);
    const key = patient([Response.json({ error: { code: 402, message: "Insufficient credits" } }, { status: 402 })]);
    await expect(key.c.chat(req)).rejects.toBeInstanceOf(KeyError);
    expect(bad.waits.length + key.waits.length).toBe(0);
  });

  it("keeps the key out of error text even if the upstream echoes it", async () => {
    const p = patient(down(20, { status: 500 }, "bad auth header Bearer sk-secret"));
    const e = await p.c.chat(req).catch((e) => e);
    expect(JSON.stringify(e.attempts) + e.message).not.toContain("sk-secret");
    expect(e.attempts[0].body).toBe("bad auth header Bearer [key]");
  });

  it("lets ChatRequest.patienceMs override client patienceMs across all provider clients without sending it upstream", async () => {
    // OpenRouter: drops flex immediately on 429, then caps standard-tier retries at 15s instead of 120s.
    const or = patient(down(20, { status: 429 }, "quota exceeded"));
    const orErr = await or.c.chat({ ...googleReq, patienceMs: 15_000 }).catch((e) => e);
    expect(orErr).toBeInstanceOf(UnavailableError);
    expect(or.elapsed()).toBe(15_000);
    expect(or.waits).toEqual([4000, 8000, 3000]);
    for (const s of or.sent) expect("patienceMs" in JSON.parse(s.body as string)).toBe(false);

    // Omitting patienceMs keeps the full 120s client patience.
    const full = patient(down(20, { status: 503 }));
    await expect(full.c.chat(req)).rejects.toBeInstanceOf(UnavailableError);
    expect(full.elapsed()).toBe(120_000);

    // Direct OpenAI, Anthropic, and Google clients also honour per-request patienceMs and never serialize it.
    const directCases: Array<{
      name: string;
      model: string;
      make: (opts: { fetch: typeof fetch; now: () => number; random: () => number; sleep: (ms: number) => Promise<void> }) => {
        chat: OpenRouterClient["chat"];
      };
    }> = [
      {
        name: "openai",
        model: "openai/gpt-5.6-luna",
        make: (o) => new OpenAIClient({ apiKey: "k", patienceMs: 120_000, ...o }),
      },
      {
        name: "anthropic",
        model: "anthropic/claude-opus-5.5",
        make: (o) => new AnthropicClient({ apiKey: "k", patienceMs: 120_000, ...o }),
      },
      {
        name: "google",
        model: "google/gemini-4-hydrogen",
        make: (o) => new GoogleClient({ apiKey: "k", patienceMs: 120_000, ...o }),
      },
    ];

    for (const tc of directCases) {
      let t = 0;
      const { fn, sent } = fakeFetch(down(20, { status: 503 }, "busy"));
      const c = tc.make({ fetch: fn, now: () => t, random: () => 0.5, sleep: async (ms) => void (t += ms) });
      const err = await c
        .chat({ model: tc.model, messages: [{ role: "user", content: "hi" }], patienceMs: 15_000 })
        .catch((e) => e);
      expect(err, tc.name).toBeInstanceOf(UnavailableError);
      expect(t, tc.name).toBe(15_000);
      expect(sent.length, tc.name).toBeGreaterThan(1);
      for (const s of sent) {
        expect("patienceMs" in JSON.parse(s.body as string), tc.name).toBe(false);
      }
    }
  });
});

describe("a key that stops working", () => {
  const answering = (status: number, body: unknown) => (async () => Response.json(body, { status })) as unknown as typeof fetch;
  const problem = (status: number, body: unknown) =>
    client(answering(status, body)).chat({ model: "m", messages: [] }).then(
      () => null,
      (e) => (e instanceof KeyError ? e.problem : `other: ${e.constructor.name}`),
    );
  it("tells revoked or expired keys from ones out of credit", async () => {
    expect(await problem(401, { error: { code: 401, message: "User not found." } })).toBe("key_invalid");
    expect(await problem(402, { error: { code: 402, message: "Insufficient credits" } })).toBe("key_out_of_credit");
    expect(await problem(403, { error: { code: 403, message: "Key limit exceeded" } })).toBe("key_out_of_credit");
    expect(await problem(200, { error: { code: 402, message: "Insufficient credits" } })).toBe("key_out_of_credit");
    expect(await problem(403, { error: { code: 403, message: "Input flagged by moderation", metadata: { flagged_input: "what's the key limit?" } } })).toBe("other: ModelError");
  });

  it("maps upstream billing/usage-limit errors in metadata.raw or message (400/403/429/200) to KeyError without retrying", async () => {
    const anthropicLimit = {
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
    };

    // Exact BYOK Anthropic HTTP 400 payload throws KeyError("key_out_of_credit") with provider/model/detail.
    const byok = fakeFetch([Response.json(anthropicLimit, { status: 400 })]);
    const err = await new OpenRouterClient({ apiKey: "sk-or-test", fetch: byok.fn, retries: 2 })
      .chat({ model: "anthropic/claude-opus-5.5", messages: [{ role: "user", content: "hi" }] })
      .catch((e) => e);
    expect(err).toBeInstanceOf(KeyError);
    expect(err.problem).toBe("key_out_of_credit");
    expect(err.model).toBe("anthropic/claude-opus-5.5");
    expect(err.provider).toBe("openrouter (Anthropic)");
    expect(err.message).toContain("workspace API usage limits");
    expect(byok.sent).toHaveLength(1);

    // Same payload inside HTTP 200 error envelope also throws KeyError.
    expect(await problem(200, anthropicLimit)).toBe("key_out_of_credit");

    // Credit balance / spend limit / OpenAI insufficient_quota on 400, 403, and 429.
    expect(
      await problem(400, {
        error: {
          code: 400,
          message: "Provider returned error",
          metadata: {
            raw: JSON.stringify({
              type: "error",
              error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." },
            }),
            provider_name: "Anthropic",
          },
        },
      }),
    ).toBe("key_out_of_credit");
    expect(await problem(400, { error: { code: 400, message: "Your credit balance is too low" } })).toBe("key_out_of_credit");
    expect(await problem(403, { error: { code: 403, message: "Monthly spend limit reached for workspace" } })).toBe("key_out_of_credit");

    const oaiQuota = fakeFetch([
      Response.json(
        {
          error: {
            code: 429,
            message: "Provider returned error",
            metadata: {
              raw: JSON.stringify({
                error: {
                  message: "You exceeded your current quota, please check your plan and billing details.",
                  type: "insufficient_quota",
                  code: "insufficient_quota",
                },
              }),
              provider_name: "OpenAI",
            },
          },
        },
        { status: 429 },
      ),
    ]);
    const oaiErr = await client(oaiQuota.fn).chat(req).catch((e) => e);
    expect(oaiErr).toBeInstanceOf(KeyError);
    expect(oaiErr.problem).toBe("key_out_of_credit");
    expect(oaiErr.provider).toBe("openrouter (OpenAI)");
    expect(oaiQuota.sent).toHaveLength(1);

    // Upstream auth error in metadata.raw maps to key_invalid.
    expect(
      await problem(400, {
        error: {
          code: 400,
          message: "Provider returned error",
          metadata: {
            raw: JSON.stringify({
              error: {
                code: 400,
                status: "INVALID_ARGUMENT",
                message: "API key not valid. Please pass a valid API key.",
                details: [{ reason: "API_KEY_INVALID" }],
              },
            }),
            provider_name: "Google",
          },
        },
      }),
    ).toBe("key_invalid");

    // Non-billing upstream 400 inside metadata.raw remains ModelError.
    expect(
      await problem(400, {
        error: {
          code: 400,
          message: "Provider returned error",
          metadata: {
            raw: JSON.stringify({
              type: "error",
              error: { type: "invalid_request_error", message: "messages: roles must alternate" },
            }),
            provider_name: "Anthropic",
          },
        },
      }),
    ).toBe("other: ModelError");

    // Key is scrubbed even if echoed in a billing/auth error detail.
    const echoed = fakeFetch([
      Response.json({ error: { code: 400, message: "Credit balance too low for key sk-secret" } }, { status: 400 }),
    ]);
    const scrubbedErr = await new OpenRouterClient({ apiKey: "sk-secret", fetch: echoed.fn, retries: 0 }).chat(req).catch((e) => e);
    expect(scrubbedErr).toBeInstanceOf(KeyError);
    expect(scrubbedErr.message).not.toContain("sk-secret");
    expect(scrubbedErr.message).toContain("[key]");
  });

  it("retries 429 with rate-limit raw payloads mentioning billing or quota instead of throwing KeyError", async () => {
    const googleRateLimit = () =>
      Response.json(
        {
          error: {
            code: 429,
            message: "Provider returned error",
            metadata: {
              raw: JSON.stringify({
                error: {
                  code: 429,
                  status: "RESOURCE_EXHAUSTED",
                  message: "You exceeded your current quota, please check your plan and billing details.",
                },
              }),
              provider_name: "Google",
            },
          },
        },
        { status: 429 },
      );

    const gFetch = fakeFetch([googleRateLimit(), googleRateLimit(), googleRateLimit()]);
    const gClient = new OpenRouterClient({ apiKey: "sk-or-test", fetch: gFetch.fn, retries: 2, sleep: async () => {} });
    const gErr = await gClient.chat({ ...googleReq, tier: "standard" }).catch((e) => e);
    expect(gErr).toBeInstanceOf(InfraError);
    expect(gErr).not.toBeInstanceOf(KeyError);
    expect(gFetch.sent).toHaveLength(3);

    const openaiRateLimit = () =>
      Response.json(
        {
          error: {
            code: 429,
            message: "Provider returned error",
            metadata: {
              raw: JSON.stringify({
                error: {
                  code: "rate_limit_exceeded",
                  type: "requests",
                  message: "Rate limit reached; please check your plan and billing details or usage limits.",
                },
              }),
              provider_name: "OpenAI",
            },
          },
        },
        { status: 429 },
      );

    const oFetch = fakeFetch([openaiRateLimit(), ok(completion)]);
    const oClient = new OpenRouterClient({ apiKey: "sk-or-test", fetch: oFetch.fn, retries: 2, sleep: async () => {} });
    const res = await oClient.chat({ ...req, tier: "standard" });
    expect(res.message.content).toBe("Yes");
    expect(oFetch.sent).toHaveLength(2);
  });
});

describe("buildBody", () => {
  it("caps max_tokens to DEFAULT_OPENROUTER_MAX_TOKENS (16384)", () => {
    expect(DEFAULT_OPENROUTER_MAX_TOKENS).toBe(16384);
    expect(buildBody(req).max_tokens).toBe(16384);
    expect(buildBody({ model: "openai/gpt-6.2-astra", messages: [{ role: "user", content: "hi" }] }).max_tokens).toBe(16384);
  });

  it("explicitly disables OpenRouter default plugins on every request without enabling web search", () => {
    const expected = [
      { id: "web", enabled: false },
      { id: "file-parser", enabled: false },
      { id: "response-healing", enabled: false },
      { id: "context-compression", enabled: false },
    ];
    expect(DISABLED_OPENROUTER_PLUGINS).toEqual(expected);

    const requests = [
      req,
      googleReq,
      { ...req, model: "anthropic/claude-opus-5.5", reasoningEffort: "high" as const },
      {
        ...req,
        tools: [{ type: "function" as const, function: { name: "ask_question", description: "Ask", parameters: {} } }],
      },
      { model: "unknown/model", messages: [] },
    ];
    for (const r of requests) {
      const body = buildBody(r);
      expect(body.plugins).toEqual(expected);
      expect(String(body.model)).not.toContain(":online");
      expect(JSON.stringify(body.tools ?? [])).not.toContain("openrouter:web_search");
    }

    const first = buildBody(req);
    (first.plugins as Array<{ id: string; enabled: boolean }>)[0]!.enabled = true;
    expect(buildBody(req).plugins).toEqual(expected);
  });

  it("caches Anthropic with a request-level marker and Gemini with a marker on the newest message", () => {
    expect(buildBody({ ...req, model: "anthropic/claude-opus-5.5" }).cache_control).toEqual({ type: "ephemeral" });
    const gemini = buildBody({ ...req, model: "google/gemini-4-neon", messages: [{ role: "system", content: "s" }, { role: "tool", tool_call_id: "c1", content: "Yes." }] });
    expect(gemini.messages).toEqual([
      { role: "system", content: "s" },
      { role: "tool", tool_call_id: "c1", content: [{ type: "text", text: "Yes.", cache_control: { type: "ephemeral" } }] },
    ]);
    expect(buildBody(req).cache_control).toBeUndefined();
    expect(buildBody(req).messages).toEqual(req.messages);
  });

  it("sets provider from model and tier", () => {
    expect(buildBody(googleReq).provider).toEqual({ order: ["google-ai-studio/flex", "google-ai-studio"], allow_fallbacks: false });
    expect(buildBody({ ...googleReq, tier: "standard" }).provider).toEqual({ order: ["google-ai-studio"], allow_fallbacks: false });
    expect(buildBody({ model: "unknown/model", messages: [] }).provider).toBeUndefined();
  });

  it("maps reasoningEffort to reasoning.effort and omits reasoning when undefined", () => {
    const base = buildBody(req);
    expect("reasoning" in base).toBe(false);
    for (const effort of REASONING_EFFORTS) {
      expect(buildBody({ ...req, reasoningEffort: effort })).toEqual({
        ...base,
        reasoning: { effort },
      });
    }
  });

  it("normalizes tool-less assistant messages with null content to empty string", () => {
    const toolCall = { id: "c1", type: "function" as const, function: { name: "ask_question", arguments: "{}" } };
    const body = buildBody({
      model: "qwen/qwen4-max",
      messages: [
        { role: "user", content: "Start" },
        { role: "assistant", content: null, tool_calls: [toolCall] },
        { role: "tool", tool_call_id: "c1", content: "No." },
        { role: "assistant", content: null },
        { role: "user", content: "Please call a tool." },
      ],
    });
    expect(body.messages).toEqual([
      { role: "user", content: "Start" },
      { role: "assistant", content: null, tool_calls: [toolCall] },
      { role: "tool", tool_call_id: "c1", content: "No." },
      { role: "assistant", content: "" },
      { role: "user", content: "Please call a tool." },
    ]);
  });
});

describe("providerFor", () => {
  it("prefers the cheapest first-party tier and falls back only to the same provider", () => {
    expect(providerFor("google/gemini-4-neon")).toEqual({ order: ["google-ai-studio/flex", "google-ai-studio"], allow_fallbacks: false });
    expect(providerFor("openai/gpt-5.6-sol")).toEqual({ order: ["openai/flex", "openai"], allow_fallbacks: false });
    expect(providerFor("anthropic/claude-opus-5.5")).toEqual({ order: ["anthropic"], allow_fallbacks: false });
  });

  it("drops flex slugs when tier is standard", () => {
    expect(providerFor("google/gemini-3.8-flash", "standard")).toEqual({ order: ["google-ai-studio"], allow_fallbacks: false });
    expect(providerFor("openai/gpt-5.6-sol", "standard")).toEqual({ order: ["openai"], allow_fallbacks: false });
    expect(providerFor("anthropic/claude-opus-5.5", "standard")).toEqual({ order: ["anthropic"], allow_fallbacks: false });
    expect(providerFor("unknown/model", "standard")).toBeUndefined();
  });
});

describe("Gemini guesser history over a long game (routed)", () => {
  // OpenRouter's Gemini replies: thought summary in `reasoning`, the same text plus the
  // thought signature in `reasoning_details`. Turn 12 returns two calls; the guesser keeps one.
  const details = (i: number, ids: string[]) => [
    { type: "reasoning.text", text: `Thought ${i}.`, format: "google-gemini-v1", index: 0 },
    ...ids.map((id) => ({ type: "reasoning.encrypted", data: `sig_${id}`, id, format: "google-gemini-v1", index: 0 })),
  ];
  const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
  const resp = (i: number, calls: ReturnType<typeof call>[]) =>
    ok({
      choices: [
        {
          finish_reason: "tool_calls",
          message: { role: "assistant", content: null, reasoning: `Thought ${i}.`, reasoning_details: details(i, calls.map((c) => c.id)), tool_calls: calls },
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.0001 },
    });
  const script = () => {
    const out: Response[] = [];
    for (let i = 1; i <= 20; i++) {
      const calls = [i === 20 ? call(`tool_${i}`, "make_guess", { guess: "Paris" }) : call(`tool_${i}`, "ask_question", { question: `Q${i}?` })];
      if (i === 12) calls.push(call("tool_12b", "ask_question", { question: "Extra?" }));
      out.push(resp(i, calls));
    }
    return out;
  };

  async function play() {
    const { fn, sent } = fakeFetch(script());
    const g = new LlmGuesser(client(fn), "google/gemini-4-hydrogen", undefined, "low");
    let input = "I'm thinking of a place. Start asking.";
    for (let turn = 1; turn <= 20; turn++) {
      await g.next(input);
      input = turn % 3 ? "Yes." : "No.";
    }
    return sent.map((s) => JSON.parse(s.body as string));
  }

  it("sends Gemini reasoning once in reasoning_details alongside each signature", async () => {
    const bodies = await play();
    expect(bodies).toHaveLength(20);
    const last = bodies.at(-1)!;
    const wire = JSON.stringify(last.messages);
    for (let i = 1; i < 20; i++) {
      expect(wire.split(`"Thought ${i}."`).length - 1).toBe(1);
      expect(wire.split(`"sig_tool_${i}"`).length - 1).toBe(1);
    }
    // The dropped second call takes its signature with it.
    expect(wire).not.toContain("Extra?");
    expect(wire).not.toContain("sig_tool_12b");

    const assistants = last.messages.filter((m: { role: string }) => m.role === "assistant");
    expect(assistants).toHaveLength(19);
    expect(assistants[11]).toEqual({
      role: "assistant",
      content: null,
      reasoning_details: details(12, ["tool_12"]),
      tool_calls: [call("tool_12", "ask_question", { question: "Q12?" })],
    });
    expect(last.reasoning).toEqual({ effort: "low" });
  });

  it("only omits exact Gemini mirrors on the wire, leaving local messages and other providers alone", () => {
    const message = { role: "assistant" as const, content: "", reasoning: "Thought 1.", reasoning_details: details(1, ["a"]) };
    const messages = [message, { ...message, reasoning: "Different" }, { ...message, reasoning_details: [] }];
    expect(buildBody({ ...googleReq, messages }).messages).toEqual([
      { role: "assistant", content: "", reasoning_details: message.reasoning_details },
      messages[1], messages[2],
    ]);
    expect(message.reasoning).toBe("Thought 1.");
    expect(buildBody({ ...req, messages }).messages).toEqual(messages);
  });

  it("marks only the newest message for caching, so the marker moves each turn and the rest is append-only", async () => {
    const bodies = await play();
    for (const b of bodies) {
      expect(JSON.stringify(b).split('"cache_control"').length - 1).toBe(1);
      expect(b.messages.at(-1).content).toEqual([{ type: "text", text: expect.any(String), cache_control: { type: "ephemeral" } }]);
    }
    for (let k = 1; k < bodies.length; k++) {
      const prev = bodies[k - 1]!.messages;
      const next = bodies[k]!.messages;
      const n = prev.length;
      expect(next.slice(0, n - 1)).toEqual(prev.slice(0, n - 1));
      // Last turn's marked message comes back as a plain string.
      expect(next[n - 1]).toEqual({ ...prev[n - 1], content: prev[n - 1].content[0].text });
      expect(bodies[k]!.tools).toEqual(bodies[0]!.tools);
    }
  });
});
