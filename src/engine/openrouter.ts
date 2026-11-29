import type { Usage } from "./types";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type Message =
  | { role: "system" | "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: ToolCall[];
      reasoning?: string | null;
      reasoning_details?: unknown[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

export interface Tool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatRequest {
  model: string;
  messages: Message[];
  tools?: Tool[];
  parallelToolCalls?: boolean;
  provider?: { order?: string[]; allow_fallbacks?: boolean };
}

export interface ChatResponse {
  message: Extract<Message, { role: "assistant" }>;
  finishReason: string | null;
  usage: Usage;
}

export interface ChatClient {
  chat(req: ChatRequest, signal?: AbortSignal): Promise<ChatResponse>;
}

export class ModelError extends Error {}
export class InfraError extends Error {}

// The API key stopped working: revoked or expired (401), or out of credit (402).
// A game on a player's key pauses on this instead of ending.
export type KeyProblem = "key_invalid" | "key_out_of_credit";
export class KeyError extends InfraError {
  constructor(readonly problem: KeyProblem) {
    super(problem === "key_invalid" ? "API key is invalid or expired" : "API key is out of credit");
  }
}
// OpenRouter may answer a key that hit its own limit with 403 "Key limit exceeded".
const keyProblem = (code: number, text = ""): KeyProblem | null =>
  code === 401 ? "key_invalid" : code === 402 || (code === 403 && /key limit/i.test(text)) ? "key_out_of_credit" : null;

interface Options {
  apiKey?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  retries?: number;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function toUsage(u: any): Usage {
  return {
    calls: 1,
    promptTokens: u?.prompt_tokens ?? 0,
    completionTokens: u?.completion_tokens ?? 0,
    cachedTokens: u?.prompt_tokens_details?.cached_tokens ?? 0,
    cost: u?.cost ?? 0,
  };
}

export function withCacheMarker(model: string, messages: Message[]): unknown[] {
  if (!model.startsWith("google/") || !messages.length) return messages;
  const last = messages.at(-1)!;
  if (typeof last.content !== "string" || !last.content) return messages;
  return [...messages.slice(0, -1), { ...last, content: [{ type: "text", text: last.content, cache_control: { type: "ephemeral" } }] }];
}

export function buildBody(req: ChatRequest): Record<string, unknown> {
  const body: Record<string, unknown> = { model: req.model, messages: withCacheMarker(req.model, req.messages) };
  if (req.tools) {
    body.tools = req.tools;
    body.tool_choice = "auto";
    if (req.parallelToolCalls !== undefined) body.parallel_tool_calls = req.parallelToolCalls;
  }
  if (req.provider) body.provider = req.provider;
  if (req.model.startsWith("anthropic/")) body.cache_control = { type: "ephemeral" };
  return body;
}

export class OpenRouterClient implements ChatClient {
  private readonly base: string;
  private readonly fetchFn: typeof fetch;
  private readonly retries: number;
  private readonly timeoutMs: number;

  constructor(private readonly opts: Options = {}) {
    this.base = opts.baseUrl ?? "https://openrouter.ai/api/v1";
    this.fetchFn = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.retries = opts.retries ?? 4;
    this.timeoutMs = opts.timeoutMs ?? 300_000;
  }

  async chat(req: ChatRequest, signal?: AbortSignal): Promise<ChatResponse> {
    const headers: Record<string, string> = { "Content-Type": "application/json", ...this.opts.headers };
    if (this.opts.apiKey) headers.Authorization = `Bearer ${this.opts.apiKey}`;
    let lastError = "";
    let provider = req.provider;
    let wait = false;
    // A 429 from a flex tier moves the call to the next listed tier at once; OpenRouter
    // returns flex capacity errors instead of trying the next slug in `order`.
    const rateLimited = () => {
      const order = provider?.order;
      if (order && order.length > 1 && order[0]!.endsWith("/flex")) {
        provider = { ...provider, order: order.slice(1) };
        wait = false;
      }
    };
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      if (wait) await sleep(Math.min(30_000, 1000 * 2 ** attempt));
      wait = true;
      let res: Response;
      try {
        const timeout = AbortSignal.timeout(this.timeoutMs);
        res = await this.fetchFn(`${this.base}/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify(buildBody({ ...req, provider })),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (e) {
        if (signal?.aborted) throw e;
        lastError = `network: ${(e as Error).message}`;
        continue;
      }
      const text = await res.text();
      if (res.status === 429 || res.status >= 500) {
        lastError = `${res.status}: ${text.slice(0, 300)}`;
        if (res.status === 429) rateLimited();
        continue;
      }
      let message = "";
      try {
        message = String(JSON.parse(text)?.error?.message ?? "");
      } catch {}
      const problem = keyProblem(res.status, message);
      if (problem) throw new KeyError(problem);
      if (!res.ok) throw new ModelError(`${res.status}: ${text.slice(0, 500)}`);
      const data = JSON.parse(text);
      if (data.error) {
        const code = Number(data.error.code);
        const problem = keyProblem(code, String(data.error.message ?? ""));
        if (problem) throw new KeyError(problem);
        lastError = `provider error ${data.error.code}: ${data.error.message}`;
        if (code === 429) rateLimited();
        if (code === 429 || code >= 500 || !code) continue;
        throw new ModelError(lastError);
      }
      const choice = data.choices?.[0];
      if (!choice) {
        lastError = "empty response";
        continue;
      }
      if (choice.finish_reason === "content_filter" || choice.native_finish_reason === "refusal") {
        throw new ModelError(`refused (${choice.native_finish_reason ?? choice.finish_reason})`);
      }
      const m = choice.message ?? {};
      return {
        message: {
          role: "assistant",
          content: m.content ?? null,
          ...(m.tool_calls?.length ? { tool_calls: m.tool_calls } : {}),
          ...(m.reasoning ? { reasoning: m.reasoning } : {}),
          ...(m.reasoning_details?.length ? { reasoning_details: m.reasoning_details } : {}),
        },
        finishReason: choice.finish_reason ?? null,
        usage: toUsage(data.usage),
      };
    }
    throw new InfraError(`gave up after ${this.retries + 1} attempts: ${lastError}`);
  }
}
