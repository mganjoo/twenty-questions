import type { CallTelemetry, Usage } from "./types";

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
  telemetry?: CallTelemetry;
}

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export function optionalTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function buildCallTelemetry(
  usage: Usage,
  message: Extract<Message, { role: "assistant" }>,
  extra: {
    reasoningTokens?: number;
    latencyMs: number;
    attempts?: number;
  },
): CallTelemetry {
  let toolCallArgsBytes = 0;
  for (const tc of message.tool_calls ?? []) {
    if (typeof tc.function?.arguments === "string") {
      toolCallArgsBytes += utf8ByteLength(tc.function.arguments);
    }
  }
  const reasoningTextBytes =
    typeof message.reasoning === "string" && message.reasoning.length > 0 ? utf8ByteLength(message.reasoning) : 0;
  const reasoningDetailsBytes =
    Array.isArray(message.reasoning_details) && message.reasoning_details.length > 0
      ? utf8ByteLength(JSON.stringify(message.reasoning_details))
      : 0;
  return {
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    cachedTokens: usage.cachedTokens,
    ...(extra.reasoningTokens !== undefined ? { reasoningTokens: extra.reasoningTokens } : {}),
    cost: usage.cost,
    latencyMs: Math.max(0, Math.round(extra.latencyMs)),
    toolCallArgsBytes,
    reasoningTextBytes,
    reasoningDetailsBytes,
    ...(extra.attempts !== undefined ? { attempts: extra.attempts } : {}),
  };
}

export interface ChatClient {
  // `onRetry` is told before each wait between attempts, by a client with `patienceMs`.
  chat(req: ChatRequest, signal?: AbortSignal, onRetry?: (r: RetryInfo) => void): Promise<ChatResponse>;
}

export class ModelError extends Error {}
export class InfraError extends Error {}

// Thrown when a single Worker/DO invocation approaches Cloudflare's external
// subrequest limit. Clients rethrow immediately without retrying, and failover
// ignores it so healthy models never trip the circuit breaker.
export class SubrequestBudgetError extends InfraError {
  constructor(limit?: number) {
    super(limit !== undefined ? `step fetch budget (${limit}) reached` : "subrequest limit reached");
  }
}

export function isSubrequestLimitError(e: unknown): boolean {
  return e instanceof SubrequestBudgetError || (e instanceof Error && /too many subrequests/i.test(e.message));
}

// The API key stopped working: revoked or expired (401), or out of credit (402, or
// provider 400/403/429 billing/credit/usage-limit errors).
// A game on a player's key pauses on this instead of ending.
export type KeyProblem = "key_invalid" | "key_out_of_credit";
export interface KeyErrorInfo {
  model?: string;
  provider?: string;
  detail?: string;
}
export class KeyError extends InfraError {
  readonly model?: string;
  readonly provider?: string;
  readonly detail?: string;

  constructor(
    readonly problem: KeyProblem,
    info?: KeyErrorInfo,
  ) {
    const base = problem === "key_invalid" ? "API key is invalid or expired" : "API key is out of credit";
    super(info?.detail ? `${base}: ${info.detail}` : base);
    this.model = info?.model;
    this.provider = info?.provider;
    this.detail = info?.detail;
  }
}

const AUTH_ERROR_CODES = new Set([
  "authentication_error",
  "invalid_api_key",
  "UNAUTHENTICATED",
  "API_KEY_INVALID",
  "API_KEY_EXPIRED",
]);

const CREDIT_ERROR_CODES = new Set([
  "insufficient_quota",
  "billing_error",
  "billing_hard_limit_reached",
  "billing_not_active",
  "account_deactivated",
  "BILLING_DISABLED",
  "ACCOUNT_STATE_INVALID",
  "CONSUMER_SUSPENDED",
]);

const RATE_LIMIT_ERROR_CODES = new Set([
  "rate_limit_exceeded",
  "rate_limit_error",
  "RATE_LIMIT_EXCEEDED",
]);

const KEY_INVALID_RE =
  /API_KEY_INVALID|invalid x-api-key|incorrect api key|invalid api key|api[ _-]?key.*(?:not valid|invalid|expired|missing)/i;

// Narrow credit/billing/spend-limit phrases safe even on HTTP 429 (never bare
// "billing", "quota", or "usage", which appear in transient rate-limit text).
const KEY_CREDIT_429_RE =
  /BILLING_DISABLED|billing_(?:hard_limit_reached|not_active|error)|billing (?:hard )?limit|billing (?:is )?(?:not active|not enabled|disabled)|credit balance|insufficient[ _-]credits?|(?:out of|no) credits?|insufficient[ _-]quota|spend(?:ing)? limit|workspace api usage limits?|key limit|payment required/i;

// Broader credit/billing phrases allowed only on non-retryable 400/403 errors.
const KEY_CREDIT_4XX_RE =
  /exceeded (?:your )?(?:current )?quota|quota.*disabled|\bbilling\b|usage limits?/i;

// Classifies provider auth, billing, credit, and workspace usage-limit errors
// across direct clients and OpenRouter (which may forward upstream errors as 400/403/429).
// On 429 (and unknown status 0), only explicit credit/auth codes or narrow credit phrases
// classify as KeyError so transient rate-limit text mentioning billing/quota still retries.
export function classifyKeyProblem(
  status: number,
  info: { codes?: readonly string[]; texts?: readonly string[] } = {},
): KeyProblem | null {
  if (status === 401) return "key_invalid";
  if (status === 402) return "key_out_of_credit";
  const codes = info.codes ?? [];
  const texts = info.texts ?? [];
  if (codes.some((c) => AUTH_ERROR_CODES.has(c))) return "key_invalid";
  if (codes.some((c) => CREDIT_ERROR_CODES.has(c))) return "key_out_of_credit";
  if (codes.some((c) => RATE_LIMIT_ERROR_CODES.has(c))) return null;
  if (status === 400 || status === 403 || status === 429 || !status) {
    if (texts.some((t) => KEY_INVALID_RE.test(t))) return "key_invalid";
    if (texts.some((t) => KEY_CREDIT_429_RE.test(t))) return "key_out_of_credit";
    if ((status === 400 || status === 403) && texts.some((t) => KEY_CREDIT_4XX_RE.test(t))) {
      return "key_out_of_credit";
    }
  }
  return null;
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
  attempt: number;
  startedAt: number;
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
  const startedAt = now();
  const deadline = patience === undefined ? 0 : startedAt + patience;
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
    const ms = Math.min(MAX_WAIT_MS, retryAfter !== null && retryAfter > 0 ? retryAfter : backoff);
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
    const res = await attempt({
      signal: attemptSignal,
      now,
      scrub,
      attempt: attempts.length + 1,
      startedAt,
    });
    if (res.ok) return res.value;
    fail(res.status, res.body);
    retryAfter = res.retryAfterMs ?? null;
    if (res.immediate) wait = false;
  }

  if (patience !== undefined) throw new UnavailableError(attempts);
  throw new InfraError(`gave up after ${attempts.length} attempts: ${lastError()}`);
}
