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

export interface RetryInfo {
  // Attempts that have failed so far.
  attempt: number;
  waitMs: number;
}

export interface ChatResponse {
  message: Extract<Message, { role: "assistant" }>;
  finishReason: string | null;
  usage: Usage;
}

export interface ChatClient {
  // `onRetry` is told before each wait between attempts, by a client with `patienceMs`.
  chat(req: ChatRequest, signal?: AbortSignal, onRetry?: (r: RetryInfo) => void): Promise<ChatResponse>;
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
// Transient failures went on for longer than the client's patience. A live game
// pauses on this; `attempts` has each try's status and the start of its body.
export interface Attempt {
  status: string;
  body: string;
}
export class UnavailableError extends InfraError {
  constructor(readonly attempts: Attempt[]) {
    const last = attempts.at(-1);
    super(`gave up after ${attempts.length} attempts: ${last ? `${last.status}: ${last.body}` : ""}`);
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
  // Live games: retry transient failures for about this long per call, backing
  // off 2, 4, 8, 16 then 30 s with jitter and honouring Retry-After (capped at
  // 30 s). Without it, `retries` attempts with plain doubling (the benchmark).
  patienceMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const BACKOFF_MS = [2000, 4000, 8000, 16000];
const MAX_WAIT_MS = 30_000;

// Seconds or an HTTP date; null when absent or unreadable.
export function retryAfterMs(h: string | null, now: number): number | null {
  if (!h) return null;
  const secs = Number(h);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(h);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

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
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(private readonly opts: Options = {}) {
    this.base = opts.baseUrl ?? "https://openrouter.ai/api/v1";
    this.fetchFn = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.retries = opts.retries ?? 4;
    this.timeoutMs = opts.timeoutMs ?? 300_000;
    this.sleep = opts.sleep ?? realSleep;
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
  }

  // Error text never carries the key, even if an upstream echoes it.
  private scrub(text: string): string {
    const k = this.opts.apiKey;
    return k ? text.split(k).join("[key]") : text;
  }

  async chat(req: ChatRequest, signal?: AbortSignal, onRetry?: (r: RetryInfo) => void): Promise<ChatResponse> {
    const headers: Record<string, string> = { "Content-Type": "application/json", ...this.opts.headers };
    if (this.opts.apiKey) headers.Authorization = `Bearer ${this.opts.apiKey}`;
    const patience = this.opts.patienceMs;
    const deadline = patience === undefined ? 0 : this.now() + patience;
    const attempts: Attempt[] = [];
    let provider = req.provider;
    let wait = false;
    let retryAfter: number | null = null;
    const fail = (status: string, body: string) => attempts.push({ status, body: this.scrub(body).slice(0, 300) });
    const lastError = () => {
      const a = attempts.at(-1)!;
      return `${a.status}: ${a.body}`;
    };
    // A 429 from a flex tier moves the call to the next listed tier at once; OpenRouter
    // returns flex capacity errors instead of trying the next slug in `order`.
    const rateLimited = () => {
      const order = provider?.order;
      if (order && order.length > 1 && order[0]!.endsWith("/flex")) {
        provider = { ...provider, order: order.slice(1) };
        wait = false;
      }
    };
    // How long to wait before the next attempt, or null to give up.
    const nextWait = (): number | null => {
      if (patience === undefined) return attempts.length > this.retries ? null : wait ? Math.min(30_000, 1000 * 2 ** attempts.length) : 0;
      if (!wait) return 0;
      const backoff = Math.round((BACKOFF_MS[attempts.length - 1] ?? MAX_WAIT_MS) * (0.8 + 0.4 * this.random()));
      const ms = Math.min(MAX_WAIT_MS, retryAfter ?? backoff);
      const left = deadline - this.now();
      return left < 1000 ? null : Math.min(ms, left);
    };
    for (;;) {
      if (attempts.length) {
        const ms = nextWait();
        if (ms === null) break;
        if (ms > 0) {
          if (patience !== undefined) onRetry?.({ attempt: attempts.length, waitMs: ms });
          await this.sleep(ms);
        }
      }
      wait = true;
      retryAfter = null;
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
        fail("network", (e as Error).message);
        continue;
      }
      const text = await res.text();
      if (res.status === 429 || res.status >= 500) {
        fail(String(res.status), text);
        retryAfter = retryAfterMs(res.headers.get("Retry-After"), this.now());
        if (res.status === 429) rateLimited();
        continue;
      }
      let message = "";
      try {
        message = String(JSON.parse(text)?.error?.message ?? "");
      } catch {}
      const problem = keyProblem(res.status, message);
      if (problem) throw new KeyError(problem);
      if (!res.ok) throw new ModelError(this.scrub(`${res.status}: ${text.slice(0, 500)}`));
      const data = JSON.parse(text);
      if (data.error) {
        const code = Number(data.error.code);
        const problem = keyProblem(code, String(data.error.message ?? ""));
        if (problem) throw new KeyError(problem);
        fail(`provider error ${data.error.code}`, String(data.error.message));
        if (code === 429) rateLimited();
        if (code === 429 || code >= 500 || !code) continue;
        throw new ModelError(lastError());
      }
      const choice = data.choices?.[0];
      if (!choice) {
        fail("empty response", text);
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
    if (patience !== undefined) throw new UnavailableError(attempts);
    throw new InfraError(`gave up after ${attempts.length} attempts: ${lastError()}`);
  }
}
