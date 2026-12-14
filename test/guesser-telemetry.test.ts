import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnthropicClient } from "../src/engine/anthropic";
import { type ChatClient, type ChatResponse } from "../src/engine/chat";
import { play } from "../src/engine/game";
import { GoogleClient } from "../src/engine/google";
import { LlmGuesser } from "../src/engine/guesser";
import type { JevClient } from "../src/engine/jev";
import { OpenAIClient } from "../src/engine/openai";
import { OpenRouterClient } from "../src/engine/openrouter";
import { RoutingChatClient } from "../src/engine/router";
import { leaderboard } from "../src/engine/scoring";
import { type GameResult, type GuesserCall, cumulativeByTurn, emptyUsage } from "../src/engine/types";
import { runJobs } from "../src/bench/runner";
import { type StoredTarget, resolveBenchStore } from "../src/bench/store";
import { ScriptedClient, reply, toolCall } from "./helpers";

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const errResp = (status: number, body: unknown = { error: { message: "transient" } }) =>
  new Response(JSON.stringify(body), { status });

const TARGET: StoredTarget = {
  id: "tiger",
  title: "Tiger",
  category: "animal",
  revid: 1,
  redirects: [],
  private: false,
};

const ARTICLE = "The tiger is a large striped wild cat native to Asia.\n";

const fakeJev: JevClient = {
  async decide() {
    return {
      answers: { same_entity: { type: "noul", noul: 0.99 } },
      usage: { ...emptyUsage(), calls: 1, promptTokens: 10, completionTokens: 1 },
    };
  },
};

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tq-guesser-telemetry-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function sumCalls(calls: readonly GuesserCall[]) {
  return calls.reduce(
    (acc, c) => ({
      calls: acc.calls + 1,
      promptTokens: acc.promptTokens + c.promptTokens,
      completionTokens: acc.completionTokens + c.completionTokens,
      cachedTokens: acc.cachedTokens + c.cachedTokens,
      cost: acc.cost + c.cost,
    }),
    { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 },
  );
}

const ALLOWED_CALL_KEYS = new Set([
  "turn",
  "kind",
  "promptTokens",
  "completionTokens",
  "cachedTokens",
  "reasoningTokens",
  "cost",
  "latencyMs",
  "toolCallArgsBytes",
  "reasoningTextBytes",
  "reasoningDetailsBytes",
]);

function assertNoRawPayloadInCalls(calls: readonly GuesserCall[]): void {
  for (const call of calls) {
    for (const key of Object.keys(call)) {
      expect(ALLOWED_CALL_KEYS.has(key), `unexpected key "${key}" on GuesserCall`).toBe(true);
    }
  }
}

function assertSumsMatchTotals(result: GameResult): void {
  expect(result.guesserCalls).toBeDefined();
  const calls = result.guesserCalls!;
  assertNoRawPayloadInCalls(calls);
  const sum = sumCalls(calls);
  expect(sum.calls).toBe(result.usage.guesser.calls);
  expect(sum.promptTokens).toBe(result.usage.guesser.promptTokens);
  expect(sum.completionTokens).toBe(result.usage.guesser.completionTokens);
  expect(sum.cachedTokens).toBe(result.usage.guesser.cachedTokens);
  expect(sum.cost).toBeCloseTo(result.usage.guesser.cost, 12);

  if (calls.length > 0) {
    const byTurn = cumulativeByTurn(calls);
    const last = byTurn.at(-1)!;
    expect(last.calls).toBe(result.usage.guesser.calls);
    expect(last.promptTokens).toBe(result.usage.guesser.promptTokens);
    expect(last.completionTokens).toBe(result.usage.guesser.completionTokens);
    expect(last.cachedTokens).toBe(result.usage.guesser.cachedTokens);
    expect(last.cost).toBeCloseTo(result.usage.guesser.cost, 12);
  }
}

// Routes answerer calls to a fixed "Yes" stub so fixture scripts only need to model the guesser.
function withStubAnswerer(guesserClient: ChatClient, answererModel: string): ChatClient {
  return {
    chat(req, signal, onRetry): Promise<ChatResponse> {
      if (req.model === answererModel) {
        return Promise.resolve(reply("Yes\nThe article says so [L1].", undefined, 0.0005));
      }
      return guesserClient.chat(req, signal, onRetry);
    },
  };
}

describe("per-call guesser telemetry across providers", () => {
  it("maps OpenRouter usage, reasoning tokens (value/0/omitted), byte lengths, nudges, malformed retries, and transport retries", async () => {
    const dir = makeTempDir();
    let clock = 1000;
    const rawDetailSentinel = "OPENROUTER_RAW_DETAIL_SENTINEL_999";
    const reasoning1 = "Narrowing down: 東京 — café.";
    const details1 = [{ type: "reasoning.text", text: reasoning1, secret: rawDetailSentinel }];
    const args1 = JSON.stringify({ question: "Is it native to 東京?" });
    const args2 = JSON.stringify({ question: "Does it have stripes?" });
    const badArgs = JSON.stringify({ wrong: 123 });
    const args3 = JSON.stringify({ guess: "Tiger" });

    const responses: Array<{ delay: number; res: Response }> = [
      // Turn 1 attempt 1: flex 429 -> immediate fallback retry
      { delay: 40, res: errResp(429, { error: { message: "flex busy" } }) },
      // Turn 1 attempt 2: succeeds with reasoning + reasoning_details + reasoning_tokens > 0
      {
        delay: 110,
        res: ok({
          id: "gen-raw-id-sentinel",
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                reasoning: reasoning1,
                reasoning_details: details1,
                tool_calls: [{ id: "tc_1", type: "function", function: { name: "ask_question", arguments: args1 } }],
              },
            },
          ],
          usage: {
            prompt_tokens: 500,
            completion_tokens: 140,
            prompt_tokens_details: { cached_tokens: 100 },
            completion_tokens_details: { reasoning_tokens: 120 },
            cost: 0.0025,
          },
        }),
      },
      // Turn 2 call 1: chats without tool call, reports reasoning_tokens: 0 explicitly
      {
        delay: 80,
        res: ok({
          choices: [
            {
              finish_reason: "stop",
              message: { role: "assistant", content: "Let me think for a second." },
            },
          ],
          usage: {
            prompt_tokens: 600,
            completion_tokens: 15,
            prompt_tokens_details: { cached_tokens: 450 },
            completion_tokens_details: { reasoning_tokens: 0 },
            cost: 0.0008,
          },
        }),
      },
      // Turn 2 call 2 (after NUDGE): valid ask_question, omits completion_tokens_details
      {
        delay: 95,
        res: ok({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "tc_2", type: "function", function: { name: "ask_question", arguments: args2 } }],
              },
            },
          ],
          usage: {
            prompt_tokens: 680,
            completion_tokens: 25,
            prompt_tokens_details: { cached_tokens: 500 },
            cost: 0.0011,
          },
        }),
      },
      // Turn 3 call 1: malformed tool call -> triggers MALFORMED_CALL retry
      {
        delay: 70,
        res: ok({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "tc_bad", type: "function", function: { name: "ask_question", arguments: badArgs } }],
              },
            },
          ],
          usage: {
            prompt_tokens: 760,
            completion_tokens: 18,
            prompt_tokens_details: { cached_tokens: 600 },
            completion_tokens_details: { reasoning_tokens: null },
            cost: 0.0009,
          },
        }),
      },
      // Turn 3 call 2 (after MALFORMED_CALL): valid make_guess
      {
        delay: 65,
        res: ok({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "tc_3", type: "function", function: { name: "make_guess", arguments: args3 } }],
              },
            },
          ],
          usage: {
            prompt_tokens: 820,
            completion_tokens: 22,
            prompt_tokens_details: { cached_tokens: 650 },
            completion_tokens_details: { reasoning_tokens: 5 },
            cost: 0.0012,
          },
        }),
      },
    ];

    const fetchFn = (async () => {
      const next = responses.shift()!;
      clock += next.delay;
      return next.res;
    }) as unknown as typeof fetch;

    const orClient = new OpenRouterClient({
      apiKey: "or-test-key",
      fetch: fetchFn,
      retries: 2,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    const outPath = join(dir, "openrouter-result.json");
    const { results } = await runJobs({
      run: "test",
      jobs: [{ target: TARGET, guesser: "openai/gpt-5.6-luna", trial: 1 }],
      budget: 10,
      concurrency: 1,
      chat: withStubAnswerer(orClient, "stub/answerer"),
      jev: fakeJev,
      answerer: "stub/answerer",
      log: () => {},
      loadArticle: () => ARTICLE,
      resultPath: () => outPath,
    });

    expect(results).toHaveLength(1);
    const written = JSON.parse(readFileSync(outPath, "utf8")) as GameResult;
    expect(written.outcome).toBe("won");
    expect(written.turnsUsed).toBe(3);
    assertSumsMatchTotals(written);

    const calls = written.guesserCalls!;
    expect(calls).toHaveLength(5);

    // Turn 1: transport retry counted ONCE and labelled "retry"
    expect(calls[0]).toEqual({
      turn: 1,
      kind: "retry",
      promptTokens: 500,
      completionTokens: 140,
      cachedTokens: 100,
      reasoningTokens: 120,
      cost: 0.0025,
      latencyMs: 150, // 40ms failed flex attempt + 110ms standard attempt
      toolCallArgsBytes: Buffer.byteLength(args1, "utf8"),
      reasoningTextBytes: Buffer.byteLength(reasoning1, "utf8"),
      reasoningDetailsBytes: Buffer.byteLength(JSON.stringify(details1), "utf8"),
    });
    // Multi-byte UTF-8 verification: byte length > JS string length
    expect(calls[0]!.toolCallArgsBytes).toBeGreaterThan(args1.length);
    expect(calls[0]!.reasoningTextBytes).toBeGreaterThan(reasoning1.length);

    // Turn 2 call 1: explicit reasoning_tokens: 0 preserved as 0
    expect(calls[1]).toEqual({
      turn: 2,
      kind: "turn",
      promptTokens: 600,
      completionTokens: 15,
      cachedTokens: 450,
      reasoningTokens: 0,
      cost: 0.0008,
      latencyMs: 80,
      toolCallArgsBytes: 0,
      reasoningTextBytes: 0,
      reasoningDetailsBytes: 0,
    });
    expect("reasoningTokens" in calls[1]!).toBe(true);

    // Turn 2 call 2: nudge call, reasoning_tokens omitted -> undefined (not 0)
    expect(calls[2]).toEqual({
      turn: 2,
      kind: "nudge",
      promptTokens: 680,
      completionTokens: 25,
      cachedTokens: 500,
      cost: 0.0011,
      latencyMs: 95,
      toolCallArgsBytes: Buffer.byteLength(args2, "utf8"),
      reasoningTextBytes: 0,
      reasoningDetailsBytes: 0,
    });
    expect(calls[2]!.reasoningTokens).toBeUndefined();
    expect("reasoningTokens" in calls[2]!).toBe(false);

    // Turn 3 call 1: malformed call with null reasoning_tokens -> omitted
    expect(calls[3]!.turn).toBe(3);
    expect(calls[3]!.kind).toBe("turn");
    expect(calls[3]!.reasoningTokens).toBeUndefined();
    expect("reasoningTokens" in calls[3]!).toBe(false);
    expect(calls[3]!.toolCallArgsBytes).toBe(Buffer.byteLength(badArgs, "utf8"));

    // Turn 3 call 2: malformed-call follow-up labelled "retry"
    expect(calls[4]!.turn).toBe(3);
    expect(calls[4]!.kind).toBe("retry");
    expect(calls[4]!.reasoningTokens).toBe(5);
    expect(calls[4]!.toolCallArgsBytes).toBe(Buffer.byteLength(args3, "utf8"));

    // Raw provider payload text never appears in the written result JSON
    const rawJson = readFileSync(outPath, "utf8");
    expect(rawJson).not.toContain(rawDetailSentinel);
    expect(rawJson).not.toContain("gen-raw-id-sentinel");
    expect(rawJson).not.toContain("You are playing 20 Questions");
    expect(JSON.stringify(written.guesserCalls)).not.toContain(reasoning1);
  });

  it("maps Google Gemini usageMetadata (thoughtsTokenCount > 0, 0, omitted), retries, and thoughtSignature byte length without leaking raw blobs", async () => {
    const dir = makeTempDir();
    let clock = 5000;
    const thoughtText = "Could be a feline.";
    const sigSentinel = "GEMINI_THOUGHT_SIGNATURE_SECRET_BLOB";
    const fc1 = { id: "g_1", name: "ask_question", args: { question: "Is it a cat?" } };
    const fc2 = { id: "g_2", name: "ask_question", args: { question: "Does it roar?" } };
    const fc3 = { id: "g_3", name: "make_guess", args: { guess: "Tiger" } };
    const parts1 = [
      { text: thoughtText, thought: true },
      { functionCall: fc1, thoughtSignature: sigSentinel },
    ];

    const responses: Array<{ delay: number; res: Response }> = [
      // Turn 1 attempt 1: 503 transient failure -> retry after 2000ms backoff
      { delay: 30, res: errResp(503, { error: { status: "UNAVAILABLE", message: "try again" } }) },
      // Turn 1 attempt 2: succeeds with thoughtsTokenCount: 160
      {
        delay: 120,
        res: ok({
          candidates: [{ content: { role: "model", parts: parts1 }, finishReason: "STOP" }],
          usageMetadata: {
            promptTokenCount: 800,
            cachedContentTokenCount: 200,
            candidatesTokenCount: 40,
            thoughtsTokenCount: 160,
          },
        }),
      },
      // Turn 2: explicit thoughtsTokenCount: 0
      {
        delay: 75,
        res: ok({
          candidates: [{ content: { role: "model", parts: [{ functionCall: fc2 }] }, finishReason: "STOP" }],
          usageMetadata: {
            promptTokenCount: 950,
            cachedContentTokenCount: 500,
            candidatesTokenCount: 30,
            thoughtsTokenCount: 0,
          },
        }),
      },
      // Turn 3: thoughtsTokenCount omitted
      {
        delay: 60,
        res: ok({
          candidates: [{ content: { role: "model", parts: [{ functionCall: fc3 }] }, finishReason: "STOP" }],
          usageMetadata: {
            promptTokenCount: 1100,
            cachedContentTokenCount: 700,
            candidatesTokenCount: 20,
          },
        }),
      },
    ];

    const fetchFn = (async () => {
      const next = responses.shift()!;
      clock += next.delay;
      return next.res;
    }) as unknown as typeof fetch;

    const googleClient = new GoogleClient({
      apiKey: "goog-test-key",
      fetch: fetchFn,
      retries: 2,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    const outPath = join(dir, "google-result.json");
    await runJobs({
      run: "test",
      jobs: [{ target: TARGET, guesser: "google/gemini-4-hydrogen", trial: 1 }],
      budget: 10,
      concurrency: 1,
      chat: withStubAnswerer(googleClient, "stub/answerer"),
      jev: fakeJev,
      answerer: "stub/answerer",
      log: () => {},
      loadArticle: () => ARTICLE,
      resultPath: () => outPath,
    });

    const written = JSON.parse(readFileSync(outPath, "utf8")) as GameResult;
    expect(written.outcome).toBe("won");
    assertSumsMatchTotals(written);

    const calls = written.guesserCalls!;
    expect(calls).toHaveLength(3);
    expect(calls[0]).toMatchObject({
      turn: 1,
      kind: "retry",
      promptTokens: 800,
      completionTokens: 200, // 40 candidates + 160 thoughts
      cachedTokens: 200,
      reasoningTokens: 160,
      latencyMs: 2150, // 30ms fail + 2000ms backoff + 120ms success
      toolCallArgsBytes: Buffer.byteLength(JSON.stringify(fc1.args), "utf8"),
      reasoningTextBytes: Buffer.byteLength(thoughtText, "utf8"),
      reasoningDetailsBytes: Buffer.byteLength(JSON.stringify(parts1), "utf8"),
    });
    expect(calls[1]).toMatchObject({
      turn: 2,
      kind: "turn",
      reasoningTokens: 0,
      latencyMs: 75,
      reasoningTextBytes: 0,
      reasoningDetailsBytes: 0,
    });
    expect("reasoningTokens" in calls[1]!).toBe(true);
    expect(calls[2]!.turn).toBe(3);
    expect(calls[2]!.kind).toBe("turn");
    expect(calls[2]!.reasoningTokens).toBeUndefined();
    expect("reasoningTokens" in calls[2]!).toBe(false);

    const rawJson = readFileSync(outPath, "utf8");
    expect(rawJson).not.toContain(sigSentinel);
    expect(JSON.stringify(written.guesserCalls)).not.toContain(thoughtText);
  });

  it("maps Anthropic usage with reasoningTokens omitted (undefined), thinking/redacted_thinking byte lengths, nudges, and 529 retries", async () => {
    const dir = makeTempDir();
    let clock = 2000;
    const thinkingText = "Checking large mammals.";
    const thinkingSig = "ANTHROPIC_THINKING_SIG_SECRET";
    const redactedBlob = "ANTHROPIC_REDACTED_DATA_SECRET";
    const thinkingBlock = { type: "thinking", thinking: thinkingText, signature: thinkingSig };
    const redactedBlock = { type: "redacted_thinking", data: redactedBlob };

    const responses: Array<{ delay: number; res: Response }> = [
      // Turn 1 attempt 1: 529 overloaded -> retry
      { delay: 25, res: errResp(529, { type: "error", error: { type: "overloaded_error", message: "busy" } }) },
      // Turn 1 attempt 2: thinking + redacted_thinking + tool_use
      {
        delay: 140,
        res: ok({
          id: "msg_1",
          type: "message",
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            thinkingBlock,
            redactedBlock,
            { type: "tool_use", id: "toolu_1", name: "ask_question", input: { question: "Is it a mammal?" } },
          ],
          usage: {
            input_tokens: 500,
            cache_creation_input_tokens: 300,
            cache_read_input_tokens: 200,
            output_tokens: 120,
          },
        }),
      },
      // Turn 2 call 1: plain text -> triggers nudge
      {
        delay: 50,
        res: ok({
          id: "msg_2",
          type: "message",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Hmm, maybe a big cat." }],
          usage: {
            input_tokens: 100,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 900,
            output_tokens: 20,
          },
        }),
      },
      // Turn 2 call 2: nudge -> make_guess
      {
        delay: 85,
        res: ok({
          id: "msg_3",
          type: "message",
          role: "assistant",
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "toolu_2", name: "make_guess", input: { guess: "Tiger" } }],
          usage: {
            input_tokens: 120,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 950,
            output_tokens: 30,
          },
        }),
      },
    ];

    const fetchFn = (async () => {
      const next = responses.shift()!;
      clock += next.delay;
      return next.res;
    }) as unknown as typeof fetch;

    const anthropicClient = new AnthropicClient({
      apiKey: "ant-test-key",
      fetch: fetchFn,
      retries: 2,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    const outPath = join(dir, "anthropic-result.json");
    await runJobs({
      run: "test",
      jobs: [{ target: TARGET, guesser: "anthropic/claude-haiku-5.5", trial: 1 }],
      budget: 10,
      concurrency: 1,
      chat: withStubAnswerer(anthropicClient, "stub/answerer"),
      jev: fakeJev,
      answerer: "stub/answerer",
      log: () => {},
      loadArticle: () => ARTICLE,
      resultPath: () => outPath,
    });

    const written = JSON.parse(readFileSync(outPath, "utf8")) as GameResult;
    expect(written.outcome).toBe("won");
    assertSumsMatchTotals(written);

    const calls = written.guesserCalls!;
    expect(calls).toHaveLength(3);
    for (const c of calls) {
      expect(c.reasoningTokens).toBeUndefined();
      expect("reasoningTokens" in c).toBe(false);
    }
    expect(calls[0]).toMatchObject({
      turn: 1,
      kind: "retry",
      promptTokens: 1000, // 500 + 300 + 200
      completionTokens: 120,
      cachedTokens: 200,
      latencyMs: 2165, // 25ms fail + 2000ms backoff + 140ms success
      toolCallArgsBytes: Buffer.byteLength(JSON.stringify({ question: "Is it a mammal?" }), "utf8"),
      reasoningTextBytes: Buffer.byteLength(thinkingText, "utf8"),
      reasoningDetailsBytes: Buffer.byteLength(JSON.stringify([thinkingBlock, redactedBlock]), "utf8"),
    });
    expect(calls[1]!.kind).toBe("turn");
    expect(calls[1]!.turn).toBe(2);
    expect(calls[2]!.kind).toBe("nudge");
    expect(calls[2]!.turn).toBe(2);

    const rawJson = readFileSync(outPath, "utf8");
    expect(rawJson).not.toContain(thinkingSig);
    expect(rawJson).not.toContain(redactedBlob);
    expect(JSON.stringify(written.guesserCalls)).not.toContain(thinkingText);
  });

  it("maps OpenAI Responses usage (reasoning_tokens > 0, 0, omitted), flex->auto retry, and encrypted reasoning details bytes without leaking ciphertext", async () => {
    const dir = makeTempDir();
    let clock = 3000;
    const encSentinel = "OPENAI_ENCRYPTED_REASONING_SECRET_XYZ";
    const summaryText = "Comparing felids.";
    const reasoningItem = {
      type: "reasoning",
      id: "rs_1",
      summary: [{ type: "summary_text", text: summaryText }],
      encrypted_content: encSentinel,
    };
    const args1 = JSON.stringify({ question: "Is it a predator?" });
    const args2 = JSON.stringify({ question: "Is it striped?" });
    const args3 = JSON.stringify({ guess: "Tiger" });

    const responses: Array<{ delay: number; res: Response }> = [
      // Turn 1 attempt 1: flex 429 -> immediate switch to auto
      { delay: 35, res: errResp(429, { error: { code: "rate_limit_exceeded", message: "flex full" } }) },
      // Turn 1 attempt 2: auto tier succeeds with reasoning_tokens: 180
      {
        delay: 130,
        res: ok({
          status: "completed",
          service_tier: "auto",
          output: [
            reasoningItem,
            { type: "function_call", call_id: "fc_1", name: "ask_question", arguments: args1 },
          ],
          usage: {
            input_tokens: 1000,
            input_tokens_details: { cached_tokens: 400 },
            output_tokens: 250,
            output_tokens_details: { reasoning_tokens: 180 },
          },
        }),
      },
      // Turn 2: explicit reasoning_tokens: 0
      {
        delay: 90,
        res: ok({
          status: "completed",
          service_tier: "flex",
          output: [{ type: "function_call", call_id: "fc_2", name: "ask_question", arguments: args2 }],
          usage: {
            input_tokens: 1200,
            input_tokens_details: { cached_tokens: 800 },
            output_tokens: 30,
            output_tokens_details: { reasoning_tokens: 0 },
          },
        }),
      },
      // Turn 3: output_tokens_details omitted
      {
        delay: 70,
        res: ok({
          status: "completed",
          service_tier: "flex",
          output: [{ type: "function_call", call_id: "fc_3", name: "make_guess", arguments: args3 }],
          usage: {
            input_tokens: 1400,
            input_tokens_details: { cached_tokens: 1000 },
            output_tokens: 25,
          },
        }),
      },
    ];

    const fetchFn = (async () => {
      const next = responses.shift()!;
      clock += next.delay;
      return next.res;
    }) as unknown as typeof fetch;

    const openaiClient = new OpenAIClient({
      apiKey: "sk-test-key",
      fetch: fetchFn,
      retries: 2,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    const outPath = join(dir, "openai-result.json");
    await runJobs({
      run: "test",
      jobs: [{ target: TARGET, guesser: "openai/gpt-5.6-luna", trial: 1 }],
      budget: 10,
      concurrency: 1,
      chat: withStubAnswerer(openaiClient, "stub/answerer"),
      jev: fakeJev,
      answerer: "stub/answerer",
      log: () => {},
      loadArticle: () => ARTICLE,
      resultPath: () => outPath,
    });

    const written = JSON.parse(readFileSync(outPath, "utf8")) as GameResult;
    expect(written.outcome).toBe("won");
    assertSumsMatchTotals(written);

    const calls = written.guesserCalls!;
    expect(calls).toHaveLength(3);
    expect(calls[0]).toMatchObject({
      turn: 1,
      kind: "retry",
      promptTokens: 1000,
      completionTokens: 250,
      cachedTokens: 400,
      reasoningTokens: 180,
      latencyMs: 165, // 35ms flex 429 + 130ms auto (immediate retry, no sleep)
      toolCallArgsBytes: Buffer.byteLength(args1, "utf8"),
      reasoningTextBytes: Buffer.byteLength(summaryText, "utf8"),
      reasoningDetailsBytes: Buffer.byteLength(JSON.stringify([reasoningItem]), "utf8"),
    });
    expect(calls[1]).toMatchObject({
      turn: 2,
      kind: "turn",
      reasoningTokens: 0,
      latencyMs: 90,
      reasoningTextBytes: 0,
      reasoningDetailsBytes: 0,
    });
    expect("reasoningTokens" in calls[1]!).toBe(true);
    expect(calls[2]!.reasoningTokens).toBeUndefined();
    expect("reasoningTokens" in calls[2]!).toBe(false);

    const rawJson = readFileSync(outPath, "utf8");
    expect(rawJson).not.toContain(encSentinel);
    expect(JSON.stringify(written.guesserCalls)).not.toContain(summaryText);
  });

  it("RoutingChatClient preserves provider telemetry and synthesizes fallback telemetry for custom clients", async () => {
    let clock = 100;
    const googleFetch = (async () => {
      clock += 45;
      return ok({
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ functionCall: { id: "g1", name: "make_guess", args: { guess: "Tiger" } } }],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 400,
          cachedContentTokenCount: 100,
          candidatesTokenCount: 20,
          thoughtsTokenCount: 55,
        },
      });
    }) as unknown as typeof fetch;

    const bareClient = new ScriptedClient([reply(null, [toolCall("make_guess", { guess: "Tiger" })], 0.004)]);
    const router = new RoutingChatClient(
      { google: "google", "*": "openrouter" },
      {
        google: new GoogleClient({ apiKey: "g", fetch: googleFetch, now: () => clock }),
        openrouter: bareClient,
      },
    );

    // Routed to GoogleClient: preserves exact reasoningTokens and deterministic clock latencyMs
    const gRes = await router.chat({ model: "google/gemini-4-hydrogen", messages: [{ role: "user", content: "Go" }] });
    expect(gRes.telemetry).toMatchObject({
      promptTokens: 400,
      completionTokens: 75,
      cachedTokens: 100,
      reasoningTokens: 55,
      latencyMs: 45,
      attempts: 1,
      toolCallArgsBytes: Buffer.byteLength(JSON.stringify({ guess: "Tiger" }), "utf8"),
    });

    // Routed to bare ChatClient without telemetry: router populates fallback telemetry without coercing reasoningTokens to 0
    const bRes = await router.chat({ model: "other/model", messages: [{ role: "user", content: "Go" }] });
    expect(bRes.telemetry).toBeDefined();
    expect(bRes.telemetry!.promptTokens).toBe(100);
    expect(bRes.telemetry!.completionTokens).toBe(10);
    expect(bRes.telemetry!.cost).toBe(0.004);
    expect(bRes.telemetry!.reasoningTokens).toBeUndefined();
    expect("reasoningTokens" in bRes.telemetry!).toBe(false);
    expect(bRes.telemetry!.toolCallArgsBytes).toBe(Buffer.byteLength(JSON.stringify({ guess: "Tiger" }), "utf8"));
  });

  it("runJobs through RoutingChatClient records only guesser calls and excludes answerer calls", async () => {
    const dir = makeTempDir();
    let clock = 500;
    const googleReplies = [
      ok({
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ functionCall: { id: "g1", name: "ask_question", args: { question: "Is it a cat?" } } }],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 300, cachedContentTokenCount: 0, candidatesTokenCount: 20, thoughtsTokenCount: 40 },
      }),
      ok({
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ functionCall: { id: "g2", name: "make_guess", args: { guess: "Tiger" } } }],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 420, cachedContentTokenCount: 200, candidatesTokenCount: 15, thoughtsTokenCount: 10 },
      }),
    ];
    const anthropicReplies = [
      ok({
        id: "msg_ans",
        type: "message",
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Yes\nThe article says so [L1]." }],
        usage: { input_tokens: 900, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 40 },
      }),
    ];

    const router = new RoutingChatClient(
      { google: "google", anthropic: "anthropic" },
      {
        google: new GoogleClient({
          apiKey: "g",
          now: () => clock,
          fetch: (async () => {
            clock += 50;
            return googleReplies.shift()!;
          }) as unknown as typeof fetch,
        }),
        anthropic: new AnthropicClient({
          apiKey: "a",
          now: () => clock,
          fetch: (async () => {
            clock += 60;
            return anthropicReplies.shift()!;
          }) as unknown as typeof fetch,
        }),
      },
    );

    const outPath = join(dir, "routed-result.json");
    await runJobs({
      run: "test",
      jobs: [{ target: TARGET, guesser: "google/gemini-4-hydrogen", trial: 1 }],
      budget: 10,
      concurrency: 1,
      chat: router,
      jev: fakeJev,
      answerer: "anthropic/claude-haiku-5.5",
      log: () => {},
      loadArticle: () => ARTICLE,
      resultPath: () => outPath,
    });

    const written = JSON.parse(readFileSync(outPath, "utf8")) as GameResult;
    expect(written.outcome).toBe("won");
    expect(written.usage.answerer.calls).toBe(1);
    expect(written.guesserCalls).toHaveLength(2);
    expect(written.guesserCalls!.map((c) => c.reasoningTokens)).toEqual([40, 10]);
    assertSumsMatchTotals(written);
  });

  it("records all 3 calls when guesser forfeits after 3 nudges, matching usage totals", async () => {
    const dir = makeTempDir();
    const chat = new ScriptedClient([
      reply("Just chatting 1", undefined, 0.001),
      reply("Just chatting 2", undefined, 0.002),
      reply("Just chatting 3", undefined, 0.003),
    ]);
    const outPath = join(dir, "forfeit-result.json");
    await runJobs({
      run: "test",
      jobs: [{ target: TARGET, guesser: "openai/gpt-5.6-luna", trial: 1 }],
      budget: 10,
      concurrency: 1,
      chat: withStubAnswerer(chat, "stub/answerer"),
      jev: fakeJev,
      answerer: "stub/answerer",
      log: () => {},
      loadArticle: () => ARTICLE,
      resultPath: () => outPath,
    });

    const written = JSON.parse(readFileSync(outPath, "utf8")) as GameResult;
    expect(written.outcome).toBe("forfeit");
    expect(written.forfeitBy).toBe("guesser");
    expect(written.turnsUsed).toBe(0);
    assertSumsMatchTotals(written);
    expect(written.guesserCalls!.map((c) => ({ turn: c.turn, kind: c.kind }))).toEqual([
      { turn: 1, kind: "turn" },
      { turn: 1, kind: "nudge" },
      { turn: 1, kind: "nudge" },
    ]);
  });

  it("leaves live site play() results without guesserCalls and restores legacy GuesserSnapshots cleanly", async () => {
    const client = new ScriptedClient([reply(null, [toolCall("make_guess", { guess: "Tiger" })], 0.002)]);
    const guesser = new LlmGuesser(client, "openai/gpt-5.6-luna");
    const result = await play({
      id: "live-1",
      target: TARGET,
      guesser,
      answerer: {
        answer: async () => ({ answer: "yes", reason: "", rejectedReplies: [], commands: [], cited: [], citedUnseen: [] }),
        noteWrongGuess: () => {},
      },
      judge: { judge: async () => ({ correct: true, method: "alias" }) },
      guesserModel: "openai/gpt-5.6-luna",
      answererModel: "stub/answerer",
      revealCategory: true,
      usage: () => ({ guesser: guesser.usage }),
    });
    expect("guesserCalls" in result).toBe(false);
    expect(guesser.calls).toHaveLength(1);

    // Legacy snapshot without `calls` or `turn` restores without throwing
    const restored = new LlmGuesser(new ScriptedClient([]), "m").restore({
      usage: guesser.usage,
      messages: guesser.messages,
      pendingCallId: null,
    });
    expect(restored.calls).toEqual([]);
    expect(restored.turn).toBe(0);
  });
});

describe("cumulativeByTurn", () => {
  const mkCall = (over: Partial<GuesserCall> & Pick<GuesserCall, "turn" | "kind">): GuesserCall => ({
    promptTokens: 100,
    completionTokens: 20,
    cachedTokens: 50,
    cost: 0.001,
    latencyMs: 100,
    toolCallArgsBytes: 24,
    reasoningTextBytes: 0,
    reasoningDetailsBytes: 0,
    ...over,
  });

  it("returns empty array for undefined or empty calls", () => {
    expect(cumulativeByTurn()).toEqual([]);
    expect(cumulativeByTurn([])).toEqual([]);
  });

  it("accumulates tokens, cost, calls, and latency per turn including nudges and retries", () => {
    const calls: GuesserCall[] = [
      mkCall({ turn: 2, kind: "turn", promptTokens: 300, completionTokens: 40, cachedTokens: 200, reasoningTokens: 25, cost: 0.003, latencyMs: 120 }),
      mkCall({ turn: 1, kind: "turn", promptTokens: 100, completionTokens: 15, cachedTokens: 0, reasoningTokens: 10, cost: 0.001, latencyMs: 80 }),
      mkCall({ turn: 1, kind: "nudge", promptTokens: 150, completionTokens: 20, cachedTokens: 80, reasoningTokens: 5, cost: 0.0015, latencyMs: 70 }),
      mkCall({ turn: 3, kind: "retry", promptTokens: 400, completionTokens: 50, cachedTokens: 300, reasoningTokens: 0, cost: 0.004, latencyMs: 200 }),
    ];

    const cum = cumulativeByTurn(calls);
    expect(cum).toHaveLength(3);
    expect(cum[0]).toEqual({
      turn: 1,
      calls: 2,
      promptTokens: 250,
      completionTokens: 35,
      cachedTokens: 80,
      reasoningTokens: 15,
      cost: 0.0025,
      latencyMs: 150,
    });
    expect(cum[1]).toEqual({
      turn: 2,
      calls: 3,
      promptTokens: 550,
      completionTokens: 75,
      cachedTokens: 280,
      reasoningTokens: 40,
      cost: 0.0055,
      latencyMs: 270,
    });
    expect(cum[2]).toEqual({
      turn: 3,
      calls: 4,
      promptTokens: 950,
      completionTokens: 125,
      cachedTokens: 580,
      reasoningTokens: 40,
      cost: 0.0095,
      latencyMs: 470,
    });
  });

  it("preserves explicit 0 reasoningTokens and never coerces undefined reasoningTokens to 0", () => {
    const allZero = cumulativeByTurn([
      mkCall({ turn: 1, kind: "turn", reasoningTokens: 0 }),
      mkCall({ turn: 2, kind: "turn", reasoningTokens: 0 }),
    ]);
    expect(allZero.map((r) => r.reasoningTokens)).toEqual([0, 0]);
    expect("reasoningTokens" in allZero[0]!).toBe(true);

    const allOmitted = cumulativeByTurn([
      mkCall({ turn: 1, kind: "turn" }),
      mkCall({ turn: 2, kind: "turn" }),
    ]);
    expect(allOmitted[0]!.reasoningTokens).toBeUndefined();
    expect("reasoningTokens" in allOmitted[0]!).toBe(false);
    expect(allOmitted[1]!.reasoningTokens).toBeUndefined();
    expect("reasoningTokens" in allOmitted[1]!).toBe(false);

    // Mixed: turn 1 reported reasoningTokens, turn 2 omitted it -> turn 2 omits reasoningTokens instead of treating undefined as 0
    const mixed = cumulativeByTurn([
      mkCall({ turn: 1, kind: "turn", reasoningTokens: 100 }),
      mkCall({ turn: 2, kind: "turn" }),
    ]);
    expect(mixed[0]!.reasoningTokens).toBe(100);
    expect(mixed[1]!.reasoningTokens).toBeUndefined();
    expect("reasoningTokens" in mixed[1]!).toBe(false);
  });
});

describe("backwards compatibility with existing results/", () => {
  it("parses and aggregates all existing result JSON files under results/ without guesserCalls", () => {
    const resultsRoot = join(process.cwd(), "results");
    expect(existsSync(resultsRoot)).toBe(true);

    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".json")) files.push(full);
      }
    };
    walk(resultsRoot);
    expect(files.length).toBeGreaterThan(0);

    const parsed: GameResult[] = files.map((f) => JSON.parse(readFileSync(f, "utf8")) as GameResult);
    for (const g of parsed) {
      expect(g.id).toBeTruthy();
      expect(g.usage.guesser.calls).toBeGreaterThanOrEqual(0);
      expect(g.guesserCalls).toBeUndefined();
      expect(cumulativeByTurn(g.guesserCalls)).toEqual([]);
    }
    const rows = leaderboard(parsed);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.games).toBeGreaterThan(0);
      expect(Number.isFinite(r.guesserCostPerGame)).toBe(true);
    }
  });

  it("BenchStore.loadResults loads mixed old (no guesserCalls) and new (with guesserCalls) results", async () => {
    const dir = makeTempDir();
    const store = resolveBenchStore({ targetsFile: join(dir, "targets.json") });
    store.saveTargets([TARGET]);

    // Write one legacy result without guesserCalls alongside one new result written by runJobs
    const legacyPath = store.resultPath(TARGET, "mixed", "legacy__tiger__t1");
    const sampleOld = JSON.parse(
      readFileSync(join(process.cwd(), "results/season-1/smoke/openai-gpt-5.6-luna__tiger__t1.json"), "utf8"),
    ) as GameResult;
    const { writeJson } = await import("../src/bench/store");
    writeJson(legacyPath, sampleOld);

    const newClient = new ScriptedClient([reply(null, [toolCall("make_guess", { guess: "Tiger" })], 0.002)]);
    await runJobs({
      run: "mixed",
      jobs: [{ target: TARGET, guesser: "anthropic/claude-haiku-5.5", trial: 1 }],
      budget: 10,
      concurrency: 1,
      chat: withStubAnswerer(newClient, "stub/answerer"),
      jev: fakeJev,
      answerer: "stub/answerer",
      log: () => {},
      loadArticle: () => ARTICLE,
      resultPath: (t, run, id) => store.resultPath(t, run, id),
    });

    const loaded = store.loadResults("mixed");
    expect(loaded).toHaveLength(2);
    const oldLoaded = loaded.find((g) => g.guesser === "openai/gpt-5.6-luna")!;
    const newLoaded = loaded.find((g) => g.guesser === "anthropic/claude-haiku-5.5")!;
    expect(oldLoaded.guesserCalls).toBeUndefined();
    expect(newLoaded.guesserCalls).toHaveLength(1);
    assertSumsMatchTotals(newLoaded);
    expect(leaderboard(loaded)).toHaveLength(2);
  });
});
