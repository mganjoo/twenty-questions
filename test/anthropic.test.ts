import { describe, expect, it } from "vitest";
import { AnthropicClient, DEFAULT_MAX_TOKENS, buildBody } from "../src/engine/anthropic";
import {
  InfraError,
  KeyError,
  ModelError,
  type ChatRequest,
  type Message,
  type ReasoningEffort,
  type RetryInfo,
  type Tool,
  UnavailableError,
} from "../src/engine/chat";
import { directSpecFor } from "../src/engine/models";

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

const OPUS = "anthropic/claude-opus-5.5";
const HAIKU = "anthropic/claude-haiku-5.5";

const sampleResponse = {
  id: "msg_01",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-5",
  content: [{ type: "text", text: "Yes\nIt is in Paris. [L1]" }],
  stop_reason: "end_turn",
  usage: {
    input_tokens: 1000,
    cache_creation_input_tokens: 2000,
    cache_read_input_tokens: 10_000,
    output_tokens: 500,
  },
};

const GUESSER_TOOLS: Tool[] = [
  {
    type: "function",
    function: {
      name: "ask_question",
      description: "Ask one yes/no question.",
      parameters: {
        type: "object",
        properties: { question: { type: "string" } },
        required: ["question"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "make_guess",
      description: "Guess the secret thing.",
      parameters: {
        type: "object",
        properties: { guess: { type: "string" } },
        required: ["guess"],
        additionalProperties: false,
      },
    },
  },
];

function fakeFetch(responses: Array<Response | Error>) {
  const sent: Array<{ url: string; init: RequestInit; body: any }> = [];
  const fn = (async (url: string, init: RequestInit) => {
    sent.push({ url, init, body: init.body ? JSON.parse(init.body as string) : undefined });
    const next = responses.shift();
    if (!next) throw new Error("unexpected extra fetch call");
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { fn, sent };
}

function fastClient(fn: typeof fetch, extra: Partial<ConstructorParameters<typeof AnthropicClient>[0]> = {}) {
  const waits: number[] = [];
  const client = new AnthropicClient({
    apiKey: "sk-ant-test-secret",
    fetch: fn,
    retries: 3,
    sleep: async (ms) => {
      waits.push(ms);
    },
    ...extra,
  });
  return { client, waits };
}

function patientClient(responses: Array<Response | Error>, random = 0.5) {
  const { fn, sent } = fakeFetch(responses);
  let t = 0;
  const waits: number[] = [];
  const client = new AnthropicClient({
    apiKey: "sk-ant-secret-key",
    fetch: fn,
    patienceMs: 120_000,
    now: () => t,
    random: () => random,
    sleep: async (ms) => {
      waits.push(ms);
      t += ms;
    },
  });
  return { client, sent, waits, elapsed: () => t };
}

describe("AnthropicClient request mapping", () => {
  it("POSTs to /messages with x-api-key, anthropic-version, direct model slug, and cache_control", async () => {
    const { fn, sent } = fakeFetch([ok(sampleResponse)]);
    const { client } = fastClient(fn);

    const res = await client.chat({
      model: OPUS,
      messages: [
        { role: "system", content: "You play 20 questions." },
        { role: "user", content: "Start asking." },
      ],
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    const headers = new Headers(sent[0]!.init.headers);
    expect(headers.get("x-api-key")).toBe("sk-ant-test-secret");
    expect(headers.get("anthropic-version")).toBe("2023-06-01");
    expect(headers.get("content-type")).toBe("application/json");

    expect(sent[0]!.body).toEqual({
      model: "claude-opus-5-5",
      max_tokens: DEFAULT_MAX_TOKENS,
      cache_control: { type: "ephemeral" },
      system: "You play 20 questions.",
      messages: [{ role: "user", content: "Start asking." }],
    });
    // Does not force extended thinking or effort overrides.
    expect(sent[0]!.body.thinking).toBeUndefined();
    expect(sent[0]!.body.output_config).toBeUndefined();

    expect(res.message).toEqual({ role: "assistant", content: "Yes\nIt is in Paris. [L1]" });
    expect(res.finishReason).toBe("end_turn");
  });

  it("extracts leading system messages and omits system when absent", () => {
    const withSys = buildBody(
      {
        model: OPUS,
        messages: [
          { role: "system", content: "Rule 1" },
          { role: "system", content: "Rule 2" },
          { role: "user", content: "Hi" },
        ],
      },
      "claude-opus-5-5",
    );
    expect(withSys.system).toBe("Rule 1\n\nRule 2");
    expect(withSys.messages).toEqual([{ role: "user", content: "Hi" }]);

    const noSys = buildBody({ model: OPUS, messages: [{ role: "user", content: "Hi" }] }, "claude-opus-5-5");
    expect("system" in noSys).toBe(false);
    expect(noSys.cache_control).toEqual({ type: "ephemeral" });
  });

  it("maps tools to input_schema and honours parallelToolCalls: false via disable_parallel_tool_use", () => {
    const seq = buildBody(
      { model: OPUS, messages: [{ role: "user", content: "Go" }], tools: GUESSER_TOOLS, parallelToolCalls: false },
      "claude-opus-5-5",
    );
    expect(seq.tools).toEqual([
      {
        name: "ask_question",
        description: "Ask one yes/no question.",
        input_schema: GUESSER_TOOLS[0]!.function.parameters,
      },
      {
        name: "make_guess",
        description: "Guess the secret thing.",
        input_schema: GUESSER_TOOLS[1]!.function.parameters,
      },
    ]);
    expect(seq.tool_choice).toEqual({ type: "auto", disable_parallel_tool_use: true });

    const par = buildBody({ model: OPUS, messages: [{ role: "user", content: "Go" }], tools: GUESSER_TOOLS }, "claude-opus-5-5");
    expect(par.tool_choice).toEqual({ type: "auto" });

    const noTools = buildBody({ model: OPUS, messages: [{ role: "user", content: "Go" }], parallelToolCalls: false }, "claude-opus-5-5");
    expect(noTools.tools).toBeUndefined();
    expect(noTools.tool_choice).toBeUndefined();
  });

  it("merges consecutive tool messages into a single user message with tool_result blocks", () => {
    const messages: Message[] = [
      { role: "system", content: "Answerer prompt" },
      { role: "user", content: "Is it in Europe?" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "toolu_1", type: "function", function: { name: "bash", arguments: '{"command":"head -n 5 /article.md"}' } },
          { id: "toolu_2", type: "function", function: { name: "bash", arguments: '{"command":"grep -n Europe /article.md"}' } },
        ],
      },
      { role: "tool", tool_call_id: "toolu_1", content: "Eiffel Tower is in Paris." },
      { role: "tool", tool_call_id: "toolu_2", content: "12: Located in Europe." },
    ];

    const body = buildBody({ model: OPUS, messages }, "claude-opus-5-5");
    expect(body.system).toBe("Answerer prompt");
    expect(body.messages).toEqual([
      { role: "user", content: "Is it in Europe?" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_1", name: "bash", input: { command: "head -n 5 /article.md" } },
          { type: "tool_use", id: "toolu_2", name: "bash", input: { command: "grep -n Europe /article.md" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "Eiffel Tower is in Paris." },
          { type: "tool_result", tool_use_id: "toolu_2", content: "12: Located in Europe." },
        ],
      },
    ]);
  });

  it("handles malformed tool_call arguments in history without throwing", () => {
    const body = buildBody(
      {
        model: OPUS,
        messages: [
          { role: "user", content: "Start" },
          { role: "assistant", content: null, tool_calls: [{ id: "toolu_bad", type: "function", function: { name: "ask_question", arguments: "{not json" } }] },
          { role: "tool", tool_call_id: "toolu_bad", content: "Invalid tool call." },
        ],
      },
      "claude-opus-5-5",
    );
    expect(body.messages).toEqual([
      { role: "user", content: "Start" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_bad", name: "ask_question", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_bad", content: "Invalid tool call." }] },
    ]);
  });

  it("supports custom baseUrl (trimming trailing slash), custom headers, and custom maxTokens", async () => {
    const { fn, sent } = fakeFetch([ok(sampleResponse)]);
    const { client } = fastClient(fn, {
      baseUrl: "https://proxy.example.com/v1/",
      headers: { "X-Custom": "1" },
      maxTokens: 4096,
    });
    await client.chat({ model: HAIKU, messages: [{ role: "user", content: "hi" }] });
    expect(sent[0]!.url).toBe("https://proxy.example.com/v1/messages");
    expect(new Headers(sent[0]!.init.headers).get("x-custom")).toBe("1");
    expect(sent[0]!.body.model).toBe("claude-haiku-5-5");
    expect(sent[0]!.body.max_tokens).toBe(4096);
  });

  it("maps reasoningEffort to thinking and output_config and leaves payload unchanged when omitted", () => {
    const req: ChatRequest = { model: OPUS, messages: [{ role: "user", content: "hi" }] };
    const base = buildBody(req, "claude-opus-5-5");
    expect("thinking" in base).toBe(false);
    expect("output_config" in base).toBe(false);

    const none = buildBody({ ...req, reasoningEffort: "none" }, "claude-opus-5-5");
    expect(none).toEqual({ ...base, thinking: { type: "disabled" } });
    expect("output_config" in none).toBe(false);

    const adaptiveCases: Array<[ReasoningEffort, string]> = [
      ["low", "low"],
      ["medium", "medium"],
      ["high", "high"],
      ["xhigh", "max"],
    ];
    for (const [effort, anthropicEffort] of adaptiveCases) {
      expect(buildBody({ ...req, reasoningEffort: effort }, "claude-opus-5-5")).toEqual({
        ...base,
        thinking: { type: "adaptive" },
        output_config: { effort: anthropicEffort },
      });
    }
  });

  it("throws InfraError without fetching for non-Anthropic or unknown models", async () => {
    const { fn, sent } = fakeFetch([]);
    const { client } = fastClient(fn);
    await expect(client.chat({ model: "openai/gpt-5.6-sol", messages: [{ role: "user", content: "hi" }] })).rejects.toBeInstanceOf(InfraError);
    await expect(client.chat({ model: "google/gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] })).rejects.toBeInstanceOf(InfraError);
    await expect(client.chat({ model: "unknown/model", messages: [{ role: "user", content: "hi" }] })).rejects.toBeInstanceOf(InfraError);
    expect(sent).toHaveLength(0);
  });
});

describe("AnthropicClient response mapping, thinking round-trip, and cost", () => {
  it("maps tool_use blocks and round-trips thinking & redacted_thinking blocks verbatim", async () => {
    const thinkingBlock = { type: "thinking", thinking: "Narrowing down geography.", signature: "sig_abc123" };
    const redactedBlock = { type: "redacted_thinking", data: "opaque_encrypted_payload" };
    const turn1Response = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [
        thinkingBlock,
        redactedBlock,
        { type: "text", text: "Let me ask." },
        { type: "tool_use", id: "toolu_01", name: "ask_question", input: { question: "Is it alive?" } },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 100, cache_creation_input_tokens: 500, cache_read_input_tokens: 0, output_tokens: 40 },
    };
    const turn2Response = {
      id: "msg_2",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [{ type: "tool_use", id: "toolu_02", name: "make_guess", input: { guess: "Eiffel Tower" } }],
      stop_reason: "tool_use",
      usage: { input_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 600, output_tokens: 20 },
    };

    const { fn, sent } = fakeFetch([ok(turn1Response), ok(turn2Response)]);
    const { client } = fastClient(fn);

    const history: Message[] = [
      { role: "system", content: "Play 20 questions." },
      { role: "user", content: "I'm thinking of something." },
    ];

    const r1 = await client.chat({ model: OPUS, messages: history, tools: GUESSER_TOOLS, parallelToolCalls: false });
    expect(r1.finishReason).toBe("tool_use");
    expect(r1.message).toEqual({
      role: "assistant",
      content: "Let me ask.",
      tool_calls: [{ id: "toolu_01", type: "function", function: { name: "ask_question", arguments: '{"question":"Is it alive?"}' } }],
      reasoning: "Narrowing down geography.",
      reasoning_details: [thinkingBlock, redactedBlock],
    });

    history.push(r1.message);
    history.push({ role: "tool", tool_call_id: "toolu_01", content: "No." });

    const r2 = await client.chat({ model: OPUS, messages: history, tools: GUESSER_TOOLS, parallelToolCalls: false });
    expect(r2.message).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "toolu_02", type: "function", function: { name: "make_guess", arguments: '{"guess":"Eiffel Tower"}' } }],
    });

    // Verify turn 2 sent the thinking & redacted_thinking blocks verbatim and in order before text and tool_use.
    expect(sent[1]!.body.messages).toEqual([
      { role: "user", content: "I'm thinking of something." },
      {
        role: "assistant",
        content: [
          thinkingBlock,
          redactedBlock,
          { type: "text", text: "Let me ask." },
          { type: "tool_use", id: "toolu_01", name: "ask_question", input: { question: "Is it alive?" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_01", content: "No." }],
      },
    ]);
  });

  it("computes token counts and static cost including cache read and cache write", async () => {
    const opusPricing = directSpecFor(OPUS)!.pricing;
    expect(opusPricing).toEqual({ inputPerM: 4, cachedInputPerM: 0.2, cacheWritePerM: 5, outputPerM: 20 });

    const { fn } = fakeFetch([ok(sampleResponse)]);
    const { client } = fastClient(fn);
    const r = await client.chat({ model: OPUS, messages: [{ role: "user", content: "hi" }] });

    // promptTokens = 1000 + 10000 + 2000 = 13000; cachedTokens = 10000; completionTokens = 500
    // cost = (1000*4 + 10000*0.2 + 2000*5 + 500*20) / 1_000_000 = 26000 / 1_000_000 = 0.026
    expect(r.usage.calls).toBe(1);
    expect(r.usage.promptTokens).toBe(13_000);
    expect(r.usage.completionTokens).toBe(500);
    expect(r.usage.cachedTokens).toBe(10_000);
    expect(r.usage.cost).toBeCloseTo(0.026, 10);

    // Verify Haiku pricing too: input=0.1, cached=0.01, cacheWrite=0.125, output=0.5 per 1M
    const haikuFetch = fakeFetch([
      ok({
        ...sampleResponse,
        model: "claude-haiku-5-5",
        usage: { input_tokens: 4000, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 8000, output_tokens: 1000 },
      }),
    ]);
    const haikuRes = await fastClient(haikuFetch.fn).client.chat({ model: HAIKU, messages: [{ role: "user", content: "hi" }] });
    // (4000*0.1 + 20000*0.01 + 8000*0.125 + 1000*0.5) / 1_000_000 = (400 + 200 + 1000 + 500) / 1_000_000 = 0.0021
    expect(haikuRes.usage.promptTokens).toBe(32_000);
    expect(haikuRes.usage.cachedTokens).toBe(20_000);
    expect(haikuRes.usage.completionTokens).toBe(1000);
    expect(haikuRes.usage.cost).toBeCloseTo(0.0021, 10);
  });

  it("allows an empty content array on end_turn without retrying", async () => {
    const { fn, sent } = fakeFetch([
      ok({ id: "msg_empty", type: "message", role: "assistant", content: [], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 0 } }),
    ]);
    const { client } = fastClient(fn);
    const res = await client.chat({ model: HAIKU, messages: [{ role: "user", content: "nothing to say" }] });
    expect(sent).toHaveLength(1);
    expect(res.message).toEqual({ role: "assistant", content: null });
  });
});

describe("AnthropicClient errors, retries, and key scrubbing", () => {
  const req: ChatRequest = { model: OPUS, messages: [{ role: "user", content: "hi" }] };

  it("retries on 429, 529 (overloaded), 5xx, and network errors", async () => {
    const { fn, sent } = fakeFetch([
      new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } }), { status: 429 }),
      new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }), { status: 529 }),
      new Response("bad gateway", { status: 502 }),
      new TypeError("socket hang up"),
      ok(sampleResponse),
    ]);
    const { client, waits } = fastClient(fn, { retries: 4 });

    const res = await client.chat(req);
    expect(res.message.content).toBe("Yes\nIt is in Paris. [L1]");
    expect(sent).toHaveLength(5);
    expect(waits).toEqual([2000, 4000, 8000, 16000]);
  });

  it("honours Retry-After and patience mode, throwing UnavailableError when exhausted", async () => {
    const seen: RetryInfo[] = [];
    const p = patientClient([
      new Response("rate limited", { status: 429, headers: { "Retry-After": "5" } }),
      new Response("overloaded", { status: 529, headers: { "Retry-After": "90" } }),
      ok(sampleResponse),
    ]);
    await p.client.chat(req, undefined, (r) => seen.push(r));
    expect(p.waits).toEqual([5000, 30_000]);
    expect(seen).toEqual([
      { attempt: 1, waitMs: 5000 },
      { attempt: 2, waitMs: 30_000 },
    ]);

    const exhausted = patientClient(Array.from({ length: 12 }, () => new Response("overloaded", { status: 529 })));
    const err = await exhausted.client.chat(req).catch((e) => e);
    expect(err).toBeInstanceOf(UnavailableError);
    expect(err).toBeInstanceOf(InfraError);
    expect(err.attempts[0]).toEqual({ status: "529", body: "overloaded" });
  });

  it("retries 429 rate_limit_error even when text mentions usage limits or billing", async () => {
    const rate429 = () =>
      Response.json(
        {
          type: "error",
          error: {
            type: "rate_limit_error",
            message: "This request would exceed your rate limit. Check your usage limits and billing settings.",
          },
        },
        { status: 429 },
      );
    const { fn, sent } = fakeFetch([rate429(), rate429(), rate429()]);
    const { client, waits } = fastClient(fn, { retries: 2 });
    const err = await client.chat(req).catch((e) => e);
    expect(err).toBeInstanceOf(InfraError);
    expect(err).not.toBeInstanceOf(KeyError);
    expect(sent).toHaveLength(3);
    expect(waits).toEqual([2000, 4000]);
  });

  it("throws InfraError when fixed retries are exhausted", async () => {
    const { fn } = fakeFetch([0, 1, 2].map(() => new Response("overloaded", { status: 529 })));
    const { client } = fastClient(fn, { retries: 2 });
    await expect(client.chat(req)).rejects.toBeInstanceOf(InfraError);
  });

  it("maps 401 and credit-balance 400/402/403 to KeyError without retrying", async () => {
    const check = async (status: number, body: unknown) => {
      const { fn, sent } = fakeFetch([Response.json(body, { status })]);
      const { client, waits } = fastClient(fn);
      const result = await client.chat(req).then(
        () => "ok",
        (e) => (e instanceof KeyError ? e.problem : `other:${e.constructor.name}`),
      );
      expect(sent).toHaveLength(1);
      expect(waits).toHaveLength(0);
      return result;
    };

    expect(await check(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } })).toBe("key_invalid");
    expect(await check(402, { type: "error", error: { type: "billing_error", message: "Payment required" } })).toBe("key_out_of_credit");
    // Plain-text 401/402 (e.g. from a proxy) still maps to KeyError.
    const plain401 = fakeFetch([new Response("Unauthorized", { status: 401 })]);
    await expect(fastClient(plain401.fn).client.chat(req)).rejects.toMatchObject({ problem: "key_invalid" });
    expect(
      await check(400, {
        type: "error",
        error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." },
      }),
    ).toBe("key_out_of_credit");
    expect(
      await check(400, {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "You have reached your specified workspace API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.",
        },
      }),
    ).toBe("key_out_of_credit");
    expect(
      await check(400, {
        type: "error",
        error: { type: "invalid_request_error", message: "Monthly spend limit exceeded for this workspace." },
      }),
    ).toBe("key_out_of_credit");
    expect(
      await check(403, {
        type: "error",
        error: { type: "permission_error", message: "Insufficient credit balance for workspace." },
      }),
    ).toBe("key_out_of_credit");
    expect(
      await check(429, {
        type: "error",
        error: { type: "billing_error", message: "Workspace API usage limits reached." },
      }),
    ).toBe("key_out_of_credit");

    // KeyError preserves model, provider, and scrubbed detail.
    const detailFetch = fakeFetch([
      Response.json(
        {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "You have reached your specified workspace API usage limits for sk-ant-test-secret.",
          },
        },
        { status: 400 },
      ),
    ]);
    const detailErr = await fastClient(detailFetch.fn).client.chat(req).catch((e) => e);
    expect(detailErr).toBeInstanceOf(KeyError);
    expect(detailErr.problem).toBe("key_out_of_credit");
    expect(detailErr.model).toBe(OPUS);
    expect(detailErr.provider).toBe("anthropic");
    expect(detailErr.message).toContain("workspace API usage limits");
    expect(detailErr.message).not.toContain("sk-ant-test-secret");

    // Regular 400 and non-billing 403 stay ModelError.
    expect(
      await check(400, {
        type: "error",
        error: { type: "invalid_request_error", message: "messages: roles must alternate" },
      }),
    ).toBe("other:ModelError");
    expect(
      await check(403, {
        type: "error",
        error: { type: "permission_error", message: "Your API key does not have permission to use the specified resource." },
      }),
    ).toBe("other:ModelError");
  });

  it("maps stop_reason === 'refusal' to ModelError without retrying", async () => {
    const refused = fakeFetch([
      ok({
        id: "msg_ref",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "I cannot help with that." }],
        stop_reason: "refusal",
        stop_details: { category: "safety" },
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    ]);
    const { client, waits } = fastClient(refused.fn);
    await expect(client.chat(req)).rejects.toThrow(ModelError);
    expect(refused.sent).toHaveLength(1);
    expect(waits).toHaveLength(0);
  });

  it("scrubs the API key from both retryable and non-retryable error messages", async () => {
    const p = patientClient(Array.from({ length: 12 }, () => new Response("rejected x-api-key sk-ant-secret-key", { status: 500 })));
    const retryErr = await p.client.chat(req).catch((e) => e);
    expect(retryErr).toBeInstanceOf(UnavailableError);
    expect(JSON.stringify(retryErr.attempts) + retryErr.message).not.toContain("sk-ant-secret-key");
    expect(retryErr.attempts[0].body).toBe("rejected x-api-key [key]");

    const bad = fakeFetch([new Response("bad request echoing sk-ant-test-secret", { status: 400 })]);
    const modelErr = await fastClient(bad.fn).client.chat(req).catch((e) => e);
    expect(modelErr).toBeInstanceOf(ModelError);
    expect(modelErr.message).not.toContain("sk-ant-test-secret");
    expect(modelErr.message).toContain("[key]");
  });

  it("propagates caller abort signal without retrying", async () => {
    const ac = new AbortController();
    ac.abort(new Error("user cancelled"));
    const fn = (async (_url: string, init: RequestInit) => {
      if (init.signal?.aborted) throw init.signal.reason;
      return ok(sampleResponse);
    }) as unknown as typeof fetch;
    const { client, waits } = fastClient(fn);
    await expect(client.chat(req, ac.signal)).rejects.toThrow("user cancelled");
    expect(waits).toHaveLength(0);
  });
});
