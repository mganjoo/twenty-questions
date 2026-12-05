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

export const REASONING_EFFORTS = ["none", "low", "medium", "high", "xhigh"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
export const isReasoningEffort = (v: unknown): v is ReasoningEffort =>
  typeof v === "string" && (REASONING_EFFORTS as readonly string[]).includes(v);

export interface ChatRequest {
  model: string;
  messages: Message[];
  tools?: Tool[];
  parallelToolCalls?: boolean;
  // Provider-neutral latency hint: "standard" opts out of slower flex tiers.
  tier?: "standard";
  reasoningEffort?: ReasoningEffort;
  // Per-call override for the client's retry patience (ms); never sent upstream.
  patienceMs?: number;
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

export interface RetryOptions {
  apiKey?: string;
  retries?: number;
  timeoutMs?: number;
  // Live games: retry transient failures for about this long per call, backing
  // off 2, 4, 8, 16 then 30 s with jitter and honouring Retry-After (capped at
  // 30 s). Without it, `retries` attempts with plain doubling (the benchmark).
  patienceMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
}

export type AttemptResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: string; body: string; retryAfterMs?: number | null; immediate?: boolean };

export interface AttemptContext {
  signal: AbortSignal;
  now: () => number;
  scrub: (text: string) => string;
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

// Error text never carries the key, even if an upstream echoes it.
export function scrubKey(text: string, apiKey?: string): string {
  return apiKey ? text.split(apiKey).join("[key]") : text;
}

export function withPatience(opts: RetryOptions, patienceMs?: number): RetryOptions {
  return patienceMs === undefined ? opts : { ...opts, patienceMs };
}

export async function runWithRetries<T>(
  opts: RetryOptions,
  attempt: (ctx: AttemptContext) => Promise<AttemptResult<T>>,
  signal?: AbortSignal,
  onRetry?: (r: RetryInfo) => void,
): Promise<T> {
  const retries = opts.retries ?? 4;
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const sleep = opts.sleep ?? realSleep;
  const now = opts.now ?? Date.now;
  const random = opts.random ?? Math.random;
  const patience = opts.patienceMs;
  const deadline = patience === undefined ? 0 : now() + patience;
  const scrub = (text: string) => scrubKey(text, opts.apiKey);

  const attempts: Attempt[] = [];
  let wait = false;
  let retryAfter: number | null = null;
  const fail = (status: string, body: string) => attempts.push({ status, body: scrub(body).slice(0, 300) });
  const lastError = () => {
    const a = attempts.at(-1)!;
    return `${a.status}: ${a.body}`;
  };

  // How long to wait before the next attempt, or null to give up.
  const nextWait = (): number | null => {
    if (patience === undefined) return attempts.length > retries ? null : wait ? Math.min(MAX_WAIT_MS, 1000 * 2 ** attempts.length) : 0;
    if (!wait) return 0;
    const backoff = Math.round((BACKOFF_MS[attempts.length - 1] ?? MAX_WAIT_MS) * (0.8 + 0.4 * random()));
    const ms = Math.min(MAX_WAIT_MS, retryAfter ?? backoff);
    const left = deadline - now();
    return left < 1000 ? null : Math.min(ms, left);
  };

  for (;;) {
    if (attempts.length) {
      const ms = nextWait();
      if (ms === null) break;
      if (ms > 0) {
        if (patience !== undefined) onRetry?.({ attempt: attempts.length, waitMs: ms });
        await sleep(ms);
      }
    }
    wait = true;
    retryAfter = null;
    const timeout = AbortSignal.timeout(timeoutMs);
    const attemptSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const res = await attempt({ signal: attemptSignal, now, scrub });
    if (res.ok) return res.value;
    fail(res.status, res.body);
    retryAfter = res.retryAfterMs ?? null;
    if (res.immediate) wait = false;
  }

  if (patience !== undefined) throw new UnavailableError(attempts);
  throw new InfraError(`gave up after ${attempts.length} attempts: ${lastError()}`);
}
