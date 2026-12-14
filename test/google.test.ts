import { describe, expect, it } from "vitest";
import {
  type ChatRequest,
  InfraError,
  KeyError,
  type Message,
  ModelError,
  type ReasoningEffort,
  type RetryInfo,
  type Tool,
  UnavailableError,
} from "../src/engine/chat";
import { type GeminiContent, GoogleClient, buildBody, toUsage } from "../src/engine/google";
import { LlmGuesser } from "../src/engine/guesser";
import { directSpecFor } from "../src/engine/models";
import { NUDGE } from "../src/engine/rules";

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

const FLASH = "google/gemini-3.8-flash";
const HYDROGEN = "google/gemini-4-hydrogen";
const NEON = "google/gemini-4-neon";

const sampleResponse = {
  candidates: [
    {
      content: {
        role: "model",
        parts: [{ text: "Yes\nIt is in Paris. [L1]" }],
      },
      finishReason: "STOP",
    },
  ],
  usageMetadata: {
    promptTokenCount: 10_000,
    cachedContentTokenCount: 4_000,
    candidatesTokenCount: 300,
    thoughtsTokenCount: 200,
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

function fastClient(fn: typeof fetch, extra: Partial<ConstructorParameters<typeof GoogleClient>[0]> = {}) {
  const waits: number[] = [];
  const client = new GoogleClient({
    apiKey: "AIza-test-secret",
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
  const client = new GoogleClient({
    apiKey: "AIza-patient-secret",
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

describe("GoogleClient request mapping", () => {
  it("POSTs to /models/<slug>:generateContent with x-goog-api-key header (never in URL) and systemInstruction", async () => {
    const { fn, sent } = fakeFetch([ok(sampleResponse)]);
    const { client } = fastClient(fn);

    const res = await client.chat({
      model: HYDROGEN,
      messages: [
        { role: "system", content: "You play 20 questions." },
        { role: "user", content: "Start asking." },
      ],
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent");
    expect(sent[0]!.url).not.toContain("AIza-test-secret");
    expect(sent[0]!.url).not.toContain("key=");

    const headers = new Headers(sent[0]!.init.headers);
    expect(headers.get("x-goog-api-key")).toBe("AIza-test-secret");
    expect(headers.get("content-type")).toBe("application/json");

    expect(sent[0]!.body).toEqual({
      systemInstruction: { parts: [{ text: "You play 20 questions." }] },
      contents: [{ role: "user", parts: [{ text: "Start asking." }] }],
      generationConfig: {
        thinkingConfig: { includeThoughts: true },
      },
    });
    expect(sent[0]!.body.generationConfig.thinkingConfig.thinkingBudget).toBeUndefined();
    expect(sent[0]!.body.generationConfig.thinkingConfig.thinkingLevel).toBeUndefined();
    expect(sent[0]!.body.tools).toBeUndefined();
    expect(sent[0]!.body.toolConfig).toBeUndefined();

    expect(res.message).toEqual({ role: "assistant", content: "Yes\nIt is in Paris. [L1]" });
    expect(res.finishReason).toBe("STOP");
  });

  it("joins multiple system messages and omits systemInstruction when absent", () => {
    const withSys = buildBody({
      model: FLASH,
      messages: [
        { role: "system", content: "Rule 1" },
        { role: "system", content: "Rule 2" },
        { role: "user", content: "Hi" },
      ],
    });
    expect(withSys.systemInstruction).toEqual({ parts: [{ text: "Rule 1\n\nRule 2" }] });
    expect(withSys.contents).toEqual([{ role: "user", parts: [{ text: "Hi" }] }]);

    const noSys = buildBody({ model: FLASH, messages: [{ role: "user", content: "Hi" }] });
    expect("systemInstruction" in noSys).toBe(false);
  });

  it("maps tools to functionDeclarations with parametersJsonSchema and AUTO mode", () => {
    const body = buildBody({
      model: NEON,
      messages: [{ role: "user", content: "Go" }],
      tools: GUESSER_TOOLS,
      parallelToolCalls: false,
    });
    expect(body.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: "ask_question",
            description: "Ask one yes/no question.",
            parametersJsonSchema: GUESSER_TOOLS[0]!.function.parameters,
          },
          {
            name: "make_guess",
            description: "Guess the secret thing.",
            parametersJsonSchema: GUESSER_TOOLS[1]!.function.parameters,
          },
        ],
      },
    ]);
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: "AUTO" } });
  });

  it("merges consecutive tool results into one user turn and resolves function names from prior assistant tool_calls", () => {
    const messages: Message[] = [
      { role: "system", content: "Answerer prompt" },
      { role: "user", content: "Is it in Europe?" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "tc_1", type: "function", function: { name: "bash", arguments: '{"command":"head -n 5 /article.md"}' } },
          { id: "tc_2", type: "function", function: { name: "bash", arguments: '{"command":"grep -n Europe /article.md"}' } },
        ],
      },
      { role: "tool", tool_call_id: "tc_1", content: "Eiffel Tower is in Paris." },
      { role: "tool", tool_call_id: "tc_2", content: "12: Located in Europe." },
    ];

    const body = buildBody({ model: FLASH, messages });
    expect(body.systemInstruction).toEqual({ parts: [{ text: "Answerer prompt" }] });
    expect(body.contents).toEqual([
      { role: "user", parts: [{ text: "Is it in Europe?" }] },
      {
        role: "model",
        parts: [
          { functionCall: { name: "bash", args: { command: "head -n 5 /article.md" } } },
          { functionCall: { name: "bash", args: { command: "grep -n Europe /article.md" } } },
        ],
      },
      {
        role: "user",
        parts: [
          { functionResponse: { name: "bash", response: { output: "Eiffel Tower is in Paris." } } },
          { functionResponse: { name: "bash", response: { output: "12: Located in Europe." } } },
        ],
      },
    ]);
  });

  it("handles malformed tool_call arguments in history without throwing", () => {
    const body = buildBody({
      model: FLASH,
      messages: [
        { role: "user", content: "Start" },
        { role: "assistant", content: null, tool_calls: [{ id: "tc_bad", type: "function", function: { name: "ask_question", arguments: "{not json" } }] },
        { role: "tool", tool_call_id: "tc_bad", content: "Invalid tool call." },
      ],
    });
    expect(body.contents).toEqual([
      { role: "user", parts: [{ text: "Start" }] },
      { role: "model", parts: [{ functionCall: { name: "ask_question", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { name: "ask_question", response: { output: "Invalid tool call." } } }] },
    ]);
  });

  it("supports custom baseUrl (trimming trailing slash) and custom headers", async () => {
    const { fn, sent } = fakeFetch([ok(sampleResponse)]);
    const { client } = fastClient(fn, {
      baseUrl: "https://proxy.example.com/v1beta/",
      headers: { "X-Custom": "1" },
    });
    await client.chat({ model: NEON, messages: [{ role: "user", content: "hi" }] });
    expect(sent[0]!.url).toBe("https://proxy.example.com/v1beta/models/gemini-4-neon:generateContent");
    expect(new Headers(sent[0]!.init.headers).get("x-custom")).toBe("1");
  });

  it("maps reasoningEffort into generationConfig.thinkingConfig and leaves payload unchanged when omitted", () => {
    const req: ChatRequest = { model: NEON, messages: [{ role: "user", content: "hi" }] };
    const base = buildBody(req);
    expect(base.generationConfig).toEqual({ thinkingConfig: { includeThoughts: true } });

    const cases: Array<[ReasoningEffort, Record<string, unknown>]> = [
      ["none", { thinkingBudget: 0, includeThoughts: false }],
      ["low", { thinkingLevel: "LOW", includeThoughts: true }],
      ["medium", { thinkingLevel: "MEDIUM", includeThoughts: true }],
      ["high", { thinkingLevel: "HIGH", includeThoughts: true }],
      ["xhigh", { thinkingLevel: "HIGH", includeThoughts: true }],
    ];
    for (const [effort, expected] of cases) {
      expect(buildBody({ ...req, reasoningEffort: effort })).toEqual({
        ...base,
        generationConfig: { thinkingConfig: expected },
      });
    }
  });

  it("throws InfraError without fetching for non-Google or unknown models", async () => {
    const { fn, sent } = fakeFetch([]);
    const { client } = fastClient(fn);
    await expect(client.chat({ model: "openai/gpt-5.6-sol", messages: [{ role: "user", content: "hi" }] })).rejects.toBeInstanceOf(InfraError);
    await expect(client.chat({ model: "anthropic/claude-opus-5.5", messages: [{ role: "user", content: "hi" }] })).rejects.toBeInstanceOf(InfraError);
    await expect(client.chat({ model: "google/nonexistent", messages: [{ role: "user", content: "hi" }] })).rejects.toBeInstanceOf(InfraError);
    expect(sent).toHaveLength(0);
  });
});

describe("GoogleClient response mapping, thinking round-trip, and cost", () => {
  it("extracts thought summaries, tool calls, and round-trips thought + thoughtSignature verbatim across JSON clone", async () => {
    const turn1Response = {
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              { text: "Narrowing down geography.", thought: true },
              {
                functionCall: { id: "fc_01", name: "ask_question", args: { question: "Is it in Europe?" } },
                thoughtSignature: "sig_turn1_opaque",
              },
            ],
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 200, cachedContentTokenCount: 0, candidatesTokenCount: 30, thoughtsTokenCount: 70 },
    };
    const turn2Response = {
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              { text: "Must be Paris.", thought: true },
              {
                functionCall: { name: "make_guess", args: { guess: "Paris" } },
                thoughtSignature: "sig_turn2_opaque",
              },
            ],
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 400, cachedContentTokenCount: 200, candidatesTokenCount: 20, thoughtsTokenCount: 40 },
    };

    const { fn, sent } = fakeFetch([ok(turn1Response), ok(turn2Response)]);
    const { client } = fastClient(fn);

    const history: Message[] = [
      { role: "system", content: "Play 20 questions." },
      { role: "user", content: "I'm thinking of a place." },
    ];

    const r1 = await client.chat({ model: HYDROGEN, messages: history, tools: GUESSER_TOOLS });
    expect(r1.message).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "fc_01", type: "function", function: { name: "ask_question", arguments: '{"question":"Is it in Europe?"}' } }],
      reasoning: "Narrowing down geography.",
      reasoning_details: [
        { text: "Narrowing down geography.", thought: true },
        {
          functionCall: { id: "fc_01", name: "ask_question", args: { question: "Is it in Europe?" } },
          thoughtSignature: "sig_turn1_opaque",
        },
      ],
    });

    // Simulate Durable Object checkpoint serialization/deserialization.
    const restored: Message[] = JSON.parse(JSON.stringify([...history, r1.message, { role: "tool", tool_call_id: "fc_01", content: "Yes." }]));

    const r2 = await client.chat({ model: HYDROGEN, messages: restored, tools: GUESSER_TOOLS });
    // When Gemini omits functionCall.id, a stable deterministic id is assigned.
    expect(r2.message.tool_calls).toEqual([
      { id: "call_4_0", type: "function", function: { name: "make_guess", arguments: '{"guess":"Paris"}' } },
    ]);
    expect(r2.message.reasoning).toBe("Must be Paris.");

    // Verify turn 2 echoed the raw thought part + functionCall with thoughtSignature and matched functionResponse.id.
    expect(sent[1]!.body.contents).toEqual([
      { role: "user", parts: [{ text: "I'm thinking of a place." }] },
      {
        role: "model",
        parts: [
          { text: "Narrowing down geography.", thought: true },
          {
            functionCall: { id: "fc_01", name: "ask_question", args: { question: "Is it in Europe?" } },
            thoughtSignature: "sig_turn1_opaque",
          },
        ],
      },
      {
        role: "user",
        parts: [{ functionResponse: { id: "fc_01", name: "ask_question", response: { output: "Yes." } } }],
      },
    ]);
  });

  it("omits functionResponse.id when functionCall had no native id and assigns unique IDs across turns", async () => {
    const mk = (question: string) => ({
      candidates: [
        {
          content: {
            role: "model",
            parts: [{ functionCall: { name: "ask_question", args: { question } }, thoughtSignature: `sig_${question}` }],
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 },
    });
    const { fn, sent } = fakeFetch([ok(mk("Q1?")), ok(mk("Q2?"))]);
    const { client } = fastClient(fn);

    const history: Message[] = [{ role: "user", content: "Start" }];
    const r1 = await client.chat({ model: FLASH, messages: history, tools: GUESSER_TOOLS });
    const id1 = r1.message.tool_calls![0]!.id;
    history.push(r1.message, { role: "tool", tool_call_id: id1, content: "Yes." });
    const r2 = await client.chat({ model: FLASH, messages: history, tools: GUESSER_TOOLS });
    const id2 = r2.message.tool_calls![0]!.id;

    expect(id1).not.toBe(id2);
    expect(sent[1]!.body.contents[2]).toEqual({
      role: "user",
      parts: [{ functionResponse: { name: "ask_question", response: { output: "Yes." } } }],
    });
  });

  it("drops truncated extra functionCall parts when caller kept only the first tool_call (guesser truncation)", async () => {
    const twoCalls = {
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              { text: "Thinking.", thought: true },
              { functionCall: { name: "ask_question", args: { question: "Q1?" } }, thoughtSignature: "sig_first" },
              { functionCall: { name: "ask_question", args: { question: "Q2?" } } },
            ],
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
    };

    const { fn, sent } = fakeFetch([ok(twoCalls), ok(sampleResponse)]);
    const { client } = fastClient(fn);

    const r1 = await client.chat({ model: HYDROGEN, messages: [{ role: "user", content: "Go" }], tools: GUESSER_TOOLS });
    const kept = r1.message.tool_calls!.slice(0, 1);
    const truncatedAssistant: Message = { ...r1.message, tool_calls: kept };

    await client.chat({
      model: HYDROGEN,
      messages: [{ role: "user", content: "Go" }, truncatedAssistant, { role: "tool", tool_call_id: kept[0]!.id, content: "Yes." }],
      tools: GUESSER_TOOLS,
    });

    expect(sent[1]!.body.contents[1]).toEqual({
      role: "model",
      parts: [
        { text: "Thinking.", thought: true },
        { functionCall: { name: "ask_question", args: { question: "Q1?" } }, thoughtSignature: "sig_first" },
      ],
    });
  });

  it("ignores non-Gemini reasoning_details from OpenAI, Anthropic, and OpenRouter", () => {
    const body = buildBody({
      model: NEON,
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "Ok",
          reasoning_details: [
            { type: "reasoning", id: "rs_1", encrypted_content: "E" },
            { type: "thinking", thinking: "Anthropic thought", signature: "s" },
            { type: "redacted_thinking", data: "r" },
            { type: "reasoning.encrypted", data: "or" },
          ],
        },
      ],
    });
    expect(body.contents).toEqual([
      { role: "user", parts: [{ text: "hi" }] },
      { role: "model", parts: [{ text: "Ok" }] },
    ]);
  });

  it("computes usage and cost including cached input, thinking tokens, and fail-closed fallback", async () => {
    // Gemini 3.8 Flash: input $0.75/M, cached $0.075/M, output $3.75/M
    // 6,000 uncached * 0.75 + 4,000 cached * 0.075 + (300 + 200) * 3.75 = (4500 + 300 + 1875) / 1e6 = 0.006675
    const flashFetch = fakeFetch([ok(sampleResponse)]);
    const flashRes = await fastClient(flashFetch.fn).client.chat({ model: FLASH, messages: [{ role: "user", content: "hi" }] });
    expect(flashRes.usage.calls).toBe(1);
    expect(flashRes.usage.promptTokens).toBe(10_000);
    expect(flashRes.usage.cachedTokens).toBe(4_000);
    expect(flashRes.usage.completionTokens).toBe(500);
    expect(flashRes.usage.cost).toBeCloseTo(0.006675, 10);

    // Gemini 4 Hydrogen: input $1.50/M, cached $0.075/M, output $7.50/M
    // 6,000 * 1.5 + 4,000 * 0.075 + 500 * 7.5 = (9000 + 300 + 3750) / 1e6 = 0.01305
    const hydroUsage = toUsage(sampleResponse.usageMetadata, directSpecFor(HYDROGEN)!.pricing);
    expect(hydroUsage.cost).toBeCloseTo(0.01305, 10);

    // Gemini 4 Neon: input $3.00/M, cached $0.15/M, output $15.00/M
    // 6,000 * 3 + 4,000 * 0.15 + 500 * 15 = (18000 + 600 + 7500) / 1e6 = 0.0261
    const neonUsage = toUsage(sampleResponse.usageMetadata, directSpecFor(NEON)!.pricing);
    expect(neonUsage.cost).toBeCloseTo(0.0261, 10);

    // Missing usageMetadata or zero-token usageMetadata fails closed to $0.005.
    const pricing = directSpecFor(FLASH)!.pricing;
    expect(toUsage(undefined, pricing).cost).toBe(0.005);
    expect(toUsage({ promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0 }, pricing).cost).toBe(0.005);
  });
});

describe("GoogleClient errors, retries, safety refusals, and key scrubbing", () => {
  const req: ChatRequest = { model: HYDROGEN, messages: [{ role: "user", content: "hi" }] };

  it("retries on 429, 5xx, and network errors", async () => {
    const { fn, sent } = fakeFetch([
      new Response(JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "rate limited" } }), { status: 429 }),
      new Response("service unavailable", { status: 503 }),
      new TypeError("socket hang up"),
      ok(sampleResponse),
    ]);
    const { client, waits } = fastClient(fn, { retries: 4 });

    const res = await client.chat(req);
    expect(res.message.content).toBe("Yes\nIt is in Paris. [L1]");
    expect(sent).toHaveLength(4);
    expect(waits).toEqual([2000, 4000, 8000]);
  });

  it("honours Retry-After and patience mode, throwing UnavailableError when exhausted", async () => {
    const seen: RetryInfo[] = [];
    const p = patientClient([
      new Response("rate limited", { status: 429, headers: { "Retry-After": "4" } }),
      new Response("overloaded", { status: 503, headers: { "Retry-After": "60" } }),
      ok(sampleResponse),
    ]);
    await p.client.chat(req, undefined, (r) => seen.push(r));
    expect(p.waits).toEqual([4000, 30_000]);
    expect(seen).toEqual([
      { attempt: 1, waitMs: 4000 },
      { attempt: 2, waitMs: 30_000 },
    ]);

    const exhausted = patientClient(Array.from({ length: 12 }, () => new Response("unavailable", { status: 503 })));
    const err = await exhausted.client.chat(req).catch((e) => e);
    expect(err).toBeInstanceOf(UnavailableError);
    expect(err).toBeInstanceOf(InfraError);
    expect(err.attempts[0]).toEqual({ status: "503", body: "unavailable" });
  });

  it("retries Google 429 RESOURCE_EXHAUSTED quota/billing-details text and throws InfraError when exhausted", async () => {
    const quota429 = () =>
      Response.json(
        {
          error: {
            code: 429,
            status: "RESOURCE_EXHAUSTED",
            message: "You exceeded your current quota, please check your plan and billing details.",
          },
        },
        { status: 429 },
      );

    const { fn, sent } = fakeFetch([quota429(), quota429(), quota429()]);
    const { client, waits } = fastClient(fn, { retries: 2 });
    const err = await client.chat(req).catch((e) => e);
    expect(err).toBeInstanceOf(InfraError);
    expect(err).not.toBeInstanceOf(KeyError);
    expect(sent).toHaveLength(3);
    expect(waits).toEqual([2000, 4000]);
  });

  it("throws InfraError when fixed retries are exhausted", async () => {
    const { fn } = fakeFetch([0, 1, 2].map(() => new Response("internal", { status: 500 })));
    const { client } = fastClient(fn, { retries: 2 });
    await expect(client.chat(req)).rejects.toBeInstanceOf(InfraError);
  });

  it("maps 401, invalid-key 400/403, and billing/402 to KeyError without retrying", async () => {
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

    expect(await check(401, { error: { code: 401, status: "UNAUTHENTICATED", message: "Request is missing required authentication." } })).toBe(
      "key_invalid",
    );
    expect(
      await check(400, {
        error: {
          code: 400,
          status: "INVALID_ARGUMENT",
          message: "API key not valid. Please pass a valid API key.",
          details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }],
        },
      }),
    ).toBe("key_invalid");
    expect(
      await check(403, {
        error: { code: 403, status: "PERMISSION_DENIED", message: "API key expired. Please renew the API key." },
      }),
    ).toBe("key_invalid");
    expect(await check(402, { error: { code: 402, message: "Payment required" } })).toBe("key_out_of_credit");
    expect(
      await check(403, {
        error: {
          code: 403,
          status: "PERMISSION_DENIED",
          message: "Cloud Billing is not enabled for this project.",
          details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "BILLING_DISABLED" }],
        },
      }),
    ).toBe("key_out_of_credit");
    expect(
      await check(400, {
        error: {
          code: 400,
          status: "INVALID_ARGUMENT",
          message: "Project has reached its monthly spend limit.",
        },
      }),
    ).toBe("key_out_of_credit");
    expect(
      await check(429, {
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: "Cloud Billing is not enabled for this project.",
          details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "BILLING_DISABLED" }],
        },
      }),
    ).toBe("key_out_of_credit");

    // Plain-text 401/402 still maps to KeyError.
    const plain401 = fakeFetch([new Response("Unauthorized", { status: 401 })]);
    await expect(fastClient(plain401.fn).client.chat(req)).rejects.toMatchObject({ problem: "key_invalid" });

    // Other 400/403 errors map to ModelError.
    expect(
      await check(400, {
        error: { code: 400, status: "INVALID_ARGUMENT", message: "Invalid JSON payload received." },
      }),
    ).toBe("other:ModelError");
    expect(
      await check(403, {
        error: { code: 403, status: "PERMISSION_DENIED", message: "Model is not available in your region." },
      }),
    ).toBe("other:ModelError");
  });

  it("maps promptFeedback.blockReason and safety/refusal finishReasons to ModelError without retrying", async () => {
    const promptBlocked = fakeFetch([ok({ promptFeedback: { blockReason: "SAFETY" } })]);
    const { client: c1, waits: w1 } = fastClient(promptBlocked.fn);
    await expect(c1.chat(req)).rejects.toThrow(ModelError);
    expect(promptBlocked.sent).toHaveLength(1);
    expect(w1).toHaveLength(0);

    for (const reason of ["SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII"]) {
      const blocked = fakeFetch([
        ok({
          candidates: [{ content: { role: "model", parts: [] }, finishReason: reason }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 0 },
        }),
      ]);
      const { client, waits } = fastClient(blocked.fn);
      await expect(client.chat(req), `expected ${reason} to throw ModelError`).rejects.toThrow(ModelError);
      expect(blocked.sent).toHaveLength(1);
      expect(waits).toHaveLength(0);
    }
  });

  it("scrubs the API key from both retryable and non-retryable error messages", async () => {
    const p = patientClient(Array.from({ length: 12 }, () => new Response("rejected x-goog-api-key AIza-patient-secret", { status: 500 })));
    const retryErr = await p.client.chat(req).catch((e) => e);
    expect(retryErr).toBeInstanceOf(UnavailableError);
    expect(JSON.stringify(retryErr.attempts) + retryErr.message).not.toContain("AIza-patient-secret");
    expect(retryErr.attempts[0].body).toBe("rejected x-goog-api-key [key]");

    const bad = fakeFetch([new Response("bad request echoing AIza-test-secret", { status: 400 })]);
    const modelErr = await fastClient(bad.fn).client.chat(req).catch((e) => e);
    expect(modelErr).toBeInstanceOf(ModelError);
    expect(modelErr.message).not.toContain("AIza-test-secret");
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

describe("Gemini guesser history over a long game (direct)", () => {
  // Turn 7 first chats (nudge), turn 12 returns two calls (guesser keeps one), turn 20 guesses.
  const part = (i: number, extra: Record<string, unknown> = {}) => ({
    functionCall: { ...(i % 2 === 0 ? { id: `fc_${i}` } : {}), name: "ask_question", args: { question: `Q${i}?` } },
    thoughtSignature: `sig_${i}`,
    ...extra,
  });
  const resp = (parts: unknown[]) =>
    ok({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 } });
  const script = (): Response[] => {
    const out: Response[] = [];
    for (let i = 1; i <= 20; i++) {
      const thought = { text: `Thought ${i}.`, thought: true };
      if (i === 7) out.push(resp([{ text: "Chatting 7.", thought: true }, { text: "Let me think.", thoughtSignature: "sig_7_text" }]));
      if (i === 12) out.push(resp([thought, part(i), { functionCall: { name: "ask_question", args: { question: "Extra?" } } }]));
      else if (i === 20) out.push(resp([thought, { functionCall: { name: "make_guess", args: { guess: "Paris" } }, thoughtSignature: "sig_20" }]));
      else out.push(resp([thought, part(i)]));
    }
    return out;
  };

  async function play(restoreAt?: number) {
    const { fn, sent } = fakeFetch(script());
    const { client } = fastClient(fn);
    let g = new LlmGuesser(client, HYDROGEN, undefined, "low");
    let input = "I'm thinking of a place. Start asking.";
    for (let turn = 1; turn <= 20; turn++) {
      if (turn === restoreAt) g = new LlmGuesser(client, HYDROGEN, undefined, "low").restore(JSON.parse(JSON.stringify(g.snapshot())));
      await g.next(input);
      input = turn % 3 ? "Yes." : "No.";
    }
    return sent.map((s) => s.body);
  }

  it("re-sends each turn's thought and signature exactly once, aligned with tool results", async () => {
    const bodies = await play();
    expect(bodies).toHaveLength(21);
    const last = bodies.at(-1)!;
    const wire = JSON.stringify(last);
    for (let i = 1; i < 20; i++) {
      expect(wire.split(`"Thought ${i}."`).length - 1).toBe(1);
      expect(wire.split(`"sig_${i}"`).length - 1).toBe(1);
    }
    expect(wire.split('"sig_7_text"').length - 1).toBe(1);
    expect(wire).not.toContain("Extra?");
    expect(wire).not.toContain('"reasoning"');

    const contents = last.contents as GeminiContent[];
    expect(contents.map((c) => c.role)).toEqual(contents.map((_, i) => (i % 2 ? "model" : "user")));
    const calls = contents.flatMap((c) => c.parts.filter((p) => p.functionCall));
    const results = contents.flatMap((c) => c.parts.filter((p) => p.functionResponse));
    expect(calls).toHaveLength(19);
    expect(results.map((p) => p.functionResponse!.name)).toEqual(calls.map((p) => p.functionCall!.name));
    expect(results.map((p) => p.functionResponse!.id)).toEqual(calls.map((p) => p.functionCall!.id));

    // The nudge turn: model text with its signature, then the nudge as a user turn.
    const nudged = contents.findIndex((c) => c.parts.some((p) => p.thoughtSignature === "sig_7_text"));
    expect(contents[nudged]!.parts).toEqual([{ text: "Chatting 7.", thought: true }, { text: "Let me think.", thoughtSignature: "sig_7_text" }]);
    expect(contents[nudged + 1]!.parts).toEqual([{ text: NUDGE }]);
  });

  it("only appends to the request: every body is a prefix of the next, with fixed system, tools and config", async () => {
    const bodies = await play();
    for (let k = 1; k < bodies.length; k++) {
      const prev = bodies[k - 1]!;
      const next = bodies[k]!;
      expect(next.systemInstruction).toEqual(prev.systemInstruction);
      expect(next.tools).toEqual(prev.tools);
      expect(next.generationConfig).toEqual({ thinkingConfig: { thinkingLevel: "LOW", includeThoughts: true } });
      const n = prev.contents.length;
      // The previous request's last user turn gains no parts; new turns only follow it.
      expect(next.contents.slice(0, n)).toEqual(prev.contents);
      expect(next.contents.length).toBeGreaterThan(n);
    }
  });

  it("sends the same bytes after a checkpoint restore mid-game", async () => {
    const straight = await play();
    const restored = await play(11);
    expect(restored.map((b) => JSON.stringify(b))).toEqual(straight.map((b) => JSON.stringify(b)));
  });
});
