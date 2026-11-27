import { describe, expect, it } from "vitest";
import { InfraError, ModelError, OpenRouterClient, buildBody } from "../src/engine/openrouter";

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

describe("OpenRouterClient", () => {
  it("returns the message, reasoning and real cost", async () => {
    const { fn, sent } = fakeFetch([ok(completion)]);
    const r = await client(fn).chat(req);
    expect(r.message).toMatchObject({ content: "Yes", reasoning: "thinking" });
    expect(r.usage).toMatchObject({ promptTokens: 50, cachedTokens: 40, cost: 0.0004 });
    expect(new Headers(sent[0]!.headers).get("authorization")).toBe("Bearer k");
  });

  it("retries rate limits and network errors", async () => {
    const { fn } = fakeFetch([new Response("slow down", { status: 429 }), new TypeError("socket hang up"), ok(completion)]);
    expect((await client(fn).chat(req)).message.content).toBe("Yes");
  }, 20_000);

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

describe("buildBody", () => {
  it("turns on prompt caching only for Anthropic models", () => {
    expect(buildBody({ ...req, model: "anthropic/claude-opus-5.5" }).cache_control).toEqual({ type: "ephemeral" });
    expect(buildBody(req).cache_control).toBeUndefined();
  });
});
