import { describe, expect, it } from "vitest";
import { InfraError, KeyError, type Message, ModelError, type ReasoningEffort } from "../src/engine/chat";
import { directSpecFor } from "../src/engine/models";
import { OpenAIClient, buildResponsesBody } from "../src/engine/openai";

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const fail = (status: number, error: unknown = { message: "nope" }) => new Response(JSON.stringify({ error }), { status });

const reasoningItem = {
  type: "reasoning",
  id: "rs_1",
  summary: [{ type: "summary_text", text: "Thinking about animals." }],
  encrypted_content: "ENC123",
};
const response = (over: Record<string, unknown> = {}) => ({
  status: "completed",
  service_tier: "flex",
  output: [
    reasoningItem,
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Is it alive?" }] },
  ],
  usage: { input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 400 } },
  ...over,
});

const fakeFetch = (responses: Array<Response | Error>) => {
  const sent: Array<{ url: string; init: RequestInit }> = [];
  const fn = (async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    const r = responses.shift()!;
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof fetch;
  const bodies = () => sent.map((s) => JSON.parse(s.init.body as string));
  return { fn, sent, bodies };
};

const client = (fn: typeof fetch, sleeps: number[] = []) =>
  new OpenAIClient({
    apiKey: "sk-secret",
    fetch: fn,
    retries: 2,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
const MODEL = "openai/gpt-5.6-luna";
const req = { model: MODEL, messages: [{ role: "user" as const, content: "hi" }] };

describe("OpenAIClient", () => {
  it("posts a stateless Responses request with the system message as instructions", async () => {
    const { fn, sent, bodies } = fakeFetch([ok(response())]);
    await client(fn).chat({
      model: MODEL,
      messages: [
        { role: "system", content: "You are the guesser." },
        { role: "user", content: "Go." },
      ],
    });
    expect(sent[0]!.url).toBe("https://api.openai.com/v1/responses");
    expect(new Headers(sent[0]!.init.headers).get("authorization")).toBe("Bearer sk-secret");
    const body = bodies()[0];
    expect(body).toMatchObject({
      model: "gpt-5.6-luna",
      store: false,
      instructions: "You are the guesser.",
      input: [{ role: "user", content: "Go." }],
      include: ["reasoning.encrypted_content"],
      reasoning: { summary: "auto" },
      service_tier: "flex",
    });
    expect(body.reasoning.effort).toBeUndefined();
    expect(body.tools).toBeUndefined();
  });

  it("translates assistant tool calls, tool results and tools", async () => {
    const { fn, bodies } = fakeFetch([ok(response()), ok(response())]);
    const messages: Message[] = [
      { role: "user", content: "Go." },
      {
        role: "assistant",
        content: "Checking.",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "ask", arguments: '{"q":"alive?"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "Yes" },
    ];
    const tools = [{ type: "function" as const, function: { name: "ask", description: "Ask", parameters: { type: "object" } } }];
    await client(fn).chat({ model: MODEL, messages, tools, parallelToolCalls: false });
    await client(fn).chat({ model: MODEL, messages, tools });
    const [first, second] = bodies();
    expect(first.input).toEqual([
      { role: "user", content: "Go." },
      { role: "assistant", content: "Checking." },
      { type: "function_call", call_id: "call_1", name: "ask", arguments: '{"q":"alive?"}' },
      { type: "function_call_output", call_id: "call_1", output: "Yes" },
    ]);
    expect(first.tools).toEqual([{ type: "function", name: "ask", description: "Ask", parameters: { type: "object" } }]);
    expect(first.tool_choice).toBe("auto");
    expect(first.parallel_tool_calls).toBe(false);
    expect(second.parallel_tool_calls).toBeUndefined();
  });

  it("returns text, tool calls, summary and raw reasoning items, and round-trips them", async () => {
    const out = response({
      output: [
        reasoningItem,
        { type: "function_call", id: "fc_1", call_id: "call_9", name: "guess", arguments: '{"title":"Paris"}' },
      ],
    });
    const { fn, bodies } = fakeFetch([ok(out), ok(response())]);
    const r = await client(fn).chat(req);
    expect(r.message).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_9", type: "function", function: { name: "guess", arguments: '{"title":"Paris"}' } }],
      reasoning: "Thinking about animals.",
      reasoning_details: [reasoningItem],
    });
    expect(r.finishReason).toBe("tool_calls");

    await client(fn).chat({ model: MODEL, messages: [...req.messages, r.message] });
    expect(bodies()[1].input).toEqual([
      { role: "user", content: "hi" },
      reasoningItem,
      { type: "function_call", call_id: "call_9", name: "guess", arguments: '{"title":"Paris"}' },
    ]);
  });

  it("drops reasoning details that aren't Responses reasoning items", async () => {
    const { fn, bodies } = fakeFetch([ok(response())]);
    const assistant: Message = { role: "assistant", content: "Ok", reasoning_details: [{ type: "reasoning.encrypted", data: "x" }] };
    await client(fn).chat({ model: MODEL, messages: [...req.messages, assistant] });
    expect(bodies()[0].input).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "Ok" },
    ]);
  });

  it("handles a reasoning item without a summary", async () => {
    const out = response({
      output: [
        { type: "reasoning", id: "rs_2", summary: [], encrypted_content: "E" },
        { type: "message", content: [{ type: "output_text", text: "Yes" }] },
      ],
    });
    const { fn } = fakeFetch([ok(out)]);
    const r = await client(fn).chat(req);
    expect(r.message.content).toBe("Yes");
    expect(r.message.reasoning).toBeUndefined();
    expect(r.message.reasoning_details).toHaveLength(1);
    expect(r.finishReason).toBe("stop");
  });

  it("moves a rate-limited flex call to the auto tier with no wait", async () => {
    const sleeps: number[] = [];
    const { fn, bodies } = fakeFetch([fail(429, { message: "flex capacity", code: "rate_limit_exceeded" }), ok(response())]);
    await client(fn, sleeps).chat(req);
    expect(bodies().map((b) => b.service_tier)).toEqual(["flex", "auto"]);
    expect(sleeps).toEqual([]);
  });

  it("sends auto for tier: 'standard' and keeps it on a 429", async () => {
    const sleeps: number[] = [];
    const { fn, bodies } = fakeFetch([fail(429), ok(response({ service_tier: "default" }))]);
    await client(fn, sleeps).chat({ ...req, tier: "standard" });
    expect(bodies().map((b) => b.service_tier)).toEqual(["auto", "auto"]);
    expect(sleeps).toEqual([2000]);
  });

  it("costs flex at the flex multiplier and counts cached input separately", async () => {
    const pricing = directSpecFor(MODEL)!.pricing;
    // 600 uncached + 400 cached input, 100 output.
    const standard = (600 * pricing.inputPerM + 400 * pricing.cachedInputPerM + 100 * pricing.outputPerM) / 1e6;

    const flex = fakeFetch([ok(response())]);
    const f = await client(flex.fn).chat(req);
    expect(f.usage).toMatchObject({ calls: 1, promptTokens: 1000, cachedTokens: 400, completionTokens: 100 });
    expect(f.usage.cost).toBeCloseTo(standard * pricing.flexMultiplier!, 12);

    const std = fakeFetch([ok(response({ service_tier: "default" }))]);
    const s = await client(std.fn).chat({ ...req, tier: "standard" });
    expect(s.usage.cost).toBeCloseTo(standard, 12);
  });

  it("retries 5xx, network errors and a 429 on auto", async () => {
    const sleeps: number[] = [];
    const { fn, bodies } = fakeFetch([fail(503), new TypeError("socket hang up"), ok(response())]);
    expect((await client(fn, sleeps).chat(req)).message.content).toBe("Is it alive?");
    expect(sleeps).toEqual([2000, 4000]);
    expect(bodies().map((b) => b.service_tier)).toEqual(["flex", "flex", "flex"]);

    const auto = fakeFetch([fail(429), fail(429), ok(response())]);
    await client(auto.fn).chat(req);
    expect(auto.bodies().map((b) => b.service_tier)).toEqual(["flex", "auto", "auto"]);
  });

  it("retries 429 rate_limit_exceeded even when the message mentions billing or usage limits", async () => {
    const rate429 = () =>
      fail(429, {
        code: "rate_limit_exceeded",
        type: "requests",
        message: "Rate limit reached for model. Please check your plan and billing details or usage limits.",
      });
    const { fn, sent } = fakeFetch([rate429(), rate429(), rate429()]);
    const err = await client(fn).chat({ ...req, tier: "standard" }).catch((e) => e);
    expect(err).toBeInstanceOf(InfraError);
    expect(err).not.toBeInstanceOf(KeyError);
    expect(sent).toHaveLength(3);

    const noCode429 = () => fail(429, { message: "Rate limit reached; check your plan and billing details." });
    const noCode = fakeFetch([noCode429(), ok(response({ service_tier: "default" }))]);
    const res = await client(noCode.fn).chat({ ...req, tier: "standard" });
    expect(res.message.content).toBe("Is it alive?");
    expect(noCode.sent).toHaveLength(2);
  });

  it("gives up with InfraError after its retries", async () => {
    const { fn, sent } = fakeFetch([fail(500), fail(500), fail(500)]);
    await expect(client(fn).chat(req)).rejects.toBeInstanceOf(InfraError);
    expect(sent).toHaveLength(3);
  });

  it("maps key problems", async () => {
    const cases: Array<[Response, string]> = [
      [fail(401), "key_invalid"],
      [fail(402), "key_out_of_credit"],
      [fail(429, { message: "You exceeded your current quota", type: "insufficient_quota", code: "insufficient_quota" }), "key_out_of_credit"],
      [fail(400, { message: "Billing hard limit has been reached", type: "billing_not_active", code: "billing_hard_limit_reached" }), "key_out_of_credit"],
      [fail(403, { message: "You exceeded your current quota, please check your plan and billing details." }), "key_out_of_credit"],
      [fail(400, { message: "Monthly spend limit reached for project." }), "key_out_of_credit"],
      [ok({ status: "failed", error: { code: "billing_hard_limit_reached", message: "Billing hard limit reached" } }), "key_out_of_credit"],
    ];
    for (const [res, problem] of cases) {
      const { fn, sent } = fakeFetch([res]);
      const err = await client(fn).chat(req).catch((e) => e);
      expect(err).toBeInstanceOf(KeyError);
      expect(err.problem).toBe(problem);
      expect(err.model).toBe(MODEL);
      expect(err.provider).toBe("openai");
      expect(sent).toHaveLength(1);
    }
  });

  it("throws ModelError for other 4xx and refusals", async () => {
    const bad = fakeFetch([fail(400, { message: "bad tool schema" })]);
    await expect(client(bad.fn).chat(req)).rejects.toBeInstanceOf(ModelError);

    const refusal = response({ output: [{ type: "message", content: [{ type: "refusal", refusal: "I can't help." }] }] });
    const r = fakeFetch([ok(refusal)]);
    await expect(client(r.fn).chat(req)).rejects.toThrow(/refused/);

    const filtered = response({ status: "incomplete", incomplete_details: { reason: "content_filter" } });
    const f = fakeFetch([ok(filtered)]);
    await expect(client(f.fn).chat(req)).rejects.toBeInstanceOf(ModelError);
  });

  it("never puts the key in error text", async () => {
    const echo = fakeFetch([fail(400, { message: "bad key sk-secret here" })]);
    const err = await client(echo.fn).chat(req).catch((e) => e);
    expect(err.message).not.toContain("sk-secret");
    expect(err.message).toContain("[key]");

    const down = fakeFetch([0, 1, 2].map(() => new Response("upstream saw sk-secret", { status: 502 })));
    const gave = await client(down.fn).chat(req).catch((e) => e);
    expect(gave).toBeInstanceOf(InfraError);
    expect(gave.message).not.toContain("sk-secret");
  });

  it("maps reasoningEffort on Responses requests and preserves default reasoning when omitted", () => {
    const spec = directSpecFor(MODEL)!;
    const base = buildResponsesBody(req, spec, "flex");
    expect(base.reasoning).toEqual({ summary: "auto" });

    const cases: Array<[ReasoningEffort, Record<string, unknown>]> = [
      ["none", { effort: "none" }],
      ["low", { effort: "low", summary: "auto" }],
      ["medium", { effort: "medium", summary: "auto" }],
      ["high", { effort: "high", summary: "auto" }],
      ["xhigh", { effort: "xhigh", summary: "auto" }],
    ];
    for (const [effort, expected] of cases) {
      expect(buildResponsesBody({ ...req, reasoningEffort: effort }, spec, "flex")).toEqual({
        ...base,
        reasoning: expected,
      });
    }
  });

  it("rejects models without a direct OpenAI spec", async () => {
    const { fn, sent } = fakeFetch([]);
    await expect(client(fn).chat({ ...req, model: "anthropic/claude-haiku-5.5" })).rejects.toBeInstanceOf(InfraError);
    await expect(client(fn).chat({ ...req, model: "google/gemini-4-neon" })).rejects.toBeInstanceOf(InfraError);
    expect(sent).toHaveLength(0);
  });
});
