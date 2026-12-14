import {
  type Attempt,
  type ChatClient,
  type ChatRequest,
  type ChatResponse,
  InfraError,
  KeyError,
  type KeyProblem,
  type Message,
  ModelError,
  type RetryInfo,
  type RetryOptions,
  SubrequestBudgetError,
  type Tool,
  type ToolCall,
  UnavailableError,
  buildCallTelemetry,
  classifyKeyProblem,
  isSubrequestLimitError,
  optionalTokenCount,
  retryAfterMs,
  runWithRetries,
  withPatience,
} from "./chat";
import { calculateCost, directSpecFor } from "./models";
import { type ProviderPin, providerFor } from "./providers";
import type { Usage } from "./types";

export {
  type Attempt,
  type ChatClient,
  type ChatRequest,
  type ChatResponse,
  InfraError,
  KeyError,
  type KeyProblem,
  type Message,
  ModelError,
  type RetryInfo,
  type Tool,
  type ToolCall,
  UnavailableError,
  retryAfterMs,
};

interface OpenRouterErrorInfo {
  provider?: string;
  detail: string;
  codes: string[];
  texts: string[];
}

// Extract message, upstream provider, error codes, and nested `metadata.raw`
// payloads (which carry BYOK/upstream Anthropic/OpenAI/Google error JSON)
// without scanning unrelated metadata fields like `flagged_input`.
function extractOpenRouterError(err: any): OpenRouterErrorInfo {
  const topMessage = typeof err?.message === "string" ? err.message : "";
  const provider =
    typeof err?.metadata?.provider_name === "string" && err.metadata.provider_name
      ? err.metadata.provider_name
      : undefined;
  const codes: string[] = [];
  const texts: string[] = [];
  if (topMessage) texts.push(topMessage);
  if (typeof err?.type === "string" && err.type) codes.push(err.type);

  let rawMessage = "";
  const raw = err?.metadata?.raw;
  if (raw !== undefined && raw !== null) {
    let parsedRaw: any = null;
    if (typeof raw === "string") {
      try {
        parsedRaw = JSON.parse(raw);
      } catch {
        rawMessage = raw;
        if (raw) texts.push(raw);
      }
    } else if (typeof raw === "object") {
      parsedRaw = raw;
    }
    if (parsedRaw && typeof parsedRaw === "object") {
      const inner = parsedRaw.error && typeof parsedRaw.error === "object" ? parsedRaw.error : parsedRaw;
      for (const v of [inner.type, inner.code, inner.status]) {
        if (typeof v === "string" && v) codes.push(v);
      }
      if (Array.isArray(inner.details)) {
        for (const d of inner.details) {
          if (d && typeof d === "object" && typeof d.reason === "string" && d.reason) {
            codes.push(d.reason);
          }
        }
      }
      const msg =
        typeof inner.message === "string" && inner.message
          ? inner.message
          : typeof inner.detail === "string" && inner.detail
            ? inner.detail
            : typeof parsedRaw.error === "string" && parsedRaw.error
              ? parsedRaw.error
              : typeof parsedRaw.message === "string" && parsedRaw.message
                ? parsedRaw.message
                : "";
      if (msg) {
        rawMessage = msg;
        texts.push(msg);
      }
    } else if (typeof raw === "string" && parsedRaw !== null) {
      rawMessage = String(parsedRaw);
      if (rawMessage) texts.push(rawMessage);
    }
  }

  return { provider, detail: rawMessage || topMessage, codes, texts };
}

interface Options extends RetryOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  headers?: Record<string, string>;
}

// Fail closed when OpenRouter omits `usage.cost` or reports 0 on non-zero tokens
// (e.g. BYOK): use static list pricing when known, else a conservative estimate.
export function toUsage(u: any, model?: string): Usage {
  const promptTokens = u?.prompt_tokens ?? 0;
  const completionTokens = u?.completion_tokens ?? 0;
  const cachedTokens = u?.prompt_tokens_details?.cached_tokens ?? 0;
  const hasTokens = promptTokens > 0 || completionTokens > 0;
  const reported = typeof u?.cost === "number" && Number.isFinite(u.cost) ? (u.cost as number) : undefined;
  // BYOK calls report cost 0 (or only OpenRouter's fee) and put the provider's charge in upstream_inference_cost.
  const rawUpstream = u?.cost_details?.upstream_inference_cost;
  const upstream = typeof rawUpstream === "number" && Number.isFinite(rawUpstream) && rawUpstream > 0 ? rawUpstream : undefined;
  let cost: number;
  if (u?.is_byok === true && upstream !== undefined && reported !== undefined && reported > 0) {
    cost = reported + upstream;
  } else if (reported !== undefined && reported > 0) {
    cost = reported;
  } else if (upstream !== undefined) {
    cost = upstream;
  } else if (reported === 0 && !hasTokens) {
    cost = 0;
  } else if (hasTokens) {
    const spec = model ? directSpecFor(model) : undefined;
    cost = spec
      ? calculateCost(spec.pricing, {
          input: Math.max(0, promptTokens - cachedTokens),
          cachedInput: cachedTokens,
          output: completionTokens,
        })
      : Math.max(0.001, (promptTokens * 5 + completionTokens * 20) / 1_000_000);
  } else {
    cost = 0.001;
  }
  return { calls: 1, promptTokens, completionTokens, cachedTokens, cost };
}

export function withCacheMarker(model: string, messages: Message[]): unknown[] {
  if (!model.startsWith("google/") || !messages.length) return messages;
  const last = messages.at(-1)!;
  if (typeof last.content !== "string" || !last.content) return messages;
  return [...messages.slice(0, -1), { ...last, content: [{ type: "text", text: last.content, cache_control: { type: "ephemeral" } }] }];
}

export const DEFAULT_OPENROUTER_MAX_TOKENS = 16384;

// Explicitly disable OpenRouter's general-purpose plugins so account- or workspace-level
// defaults (especially web search) cannot fire during a game. Omitting a plugin or passing
// `plugins: []` lets account defaults apply; each plugin must be disabled with `enabled: false`.
export const DISABLED_OPENROUTER_PLUGINS = [
  { id: "web", enabled: false },
  { id: "file-parser", enabled: false },
  { id: "response-healing", enabled: false },
  { id: "context-compression", enabled: false },
] as const;

// Strict OpenAI-compatible upstreams (e.g. Alibaba/Qwen) reject an assistant
// message with `content: null` and no `tool_calls` (which can happen when
// nudging after an empty reply). Normalize those to an empty string.
function sanitizeMessages(model: string, messages: Message[]): Message[] {
  return messages.map((m) => {
    if (m.role !== "assistant") return m;
    const normalized = m.content == null && !m.tool_calls?.length ? { ...m, content: "" } : m;
    // Gemini mirrors its summary in two fields. Preserve the ordered details
    // (including signatures) and keep the display copy in local transcripts.
    if (model.startsWith("google/gemini-") && m.reasoning &&
        m.reasoning_details?.some((part) => part && typeof part === "object" &&
          "type" in part && part.type === "reasoning.text" && "text" in part && part.text === m.reasoning)) {
      const { reasoning, ...rest } = normalized;
      return rest;
    }
    return normalized;
  });
}

export function buildBody(req: ChatRequest, provider: ProviderPin | undefined = providerFor(req.model, req.tier)): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: req.model,
    messages: withCacheMarker(req.model, sanitizeMessages(req.model, req.messages)),
    max_tokens: DEFAULT_OPENROUTER_MAX_TOKENS,
    plugins: DISABLED_OPENROUTER_PLUGINS.map((p) => ({ ...p })),
  };
  if (req.tools) {
    body.tools = req.tools;
    body.tool_choice = "auto";
    if (req.parallelToolCalls !== undefined) body.parallel_tool_calls = req.parallelToolCalls;
  }
  if (provider) body.provider = provider;
  if (req.model.startsWith("anthropic/")) body.cache_control = { type: "ephemeral" };
  if (req.reasoningEffort !== undefined) body.reasoning = { effort: req.reasoningEffort };
  return body;
}

export class OpenRouterClient implements ChatClient {
  private readonly base: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: Options = {}) {
    this.base = opts.baseUrl ?? "https://openrouter.ai/api/v1";
    this.fetchFn = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  chat(req: ChatRequest, signal?: AbortSignal, onRetry?: (r: RetryInfo) => void): Promise<ChatResponse> {
    const headers: Record<string, string> = { "Content-Type": "application/json", ...this.opts.headers };
    if (this.opts.apiKey) headers.Authorization = `Bearer ${this.opts.apiKey}`;
    let provider = providerFor(req.model, req.tier);

    // A 429 from a flex tier moves the call to the next listed tier at once; OpenRouter
    // returns flex capacity errors instead of trying the next slug in `order`.
    const dropFlex = (): boolean => {
      if (provider && provider.order.length > 1 && provider.order[0]!.endsWith("/flex")) {
        provider = { ...provider, order: provider.order.slice(1) };
        return true;
      }
      return false;
    };

    return runWithRetries(
      withPatience(this.opts, req.patienceMs),
      async ({ signal: attemptSignal, now, scrub, attempt, startedAt }) => {
        let res: Response;
        let text: string;
        try {
          res = await this.fetchFn(`${this.base}/chat/completions`, {
            method: "POST",
            headers,
            body: JSON.stringify(buildBody(req, provider)),
            signal: attemptSignal,
          });
          text = await res.text();
        } catch (e) {
          if (isSubrequestLimitError(e)) throw e instanceof SubrequestBudgetError ? e : new SubrequestBudgetError();
          if (signal?.aborted) throw e;
          return { ok: false, status: "network", body: (e as Error).message };
        }

        let parsed: any = null;
        let validJson = false;
        try {
          parsed = JSON.parse(text);
          validJson = true;
        } catch {}

        if (!res.ok) {
          const errInfo = parsed?.error
            ? extractOpenRouterError(parsed.error)
            : !validJson && text
              ? { detail: text, codes: [], texts: [text] }
              : undefined;
          const problem = classifyKeyProblem(res.status, errInfo);
          if (problem) {
            const providerLabel = errInfo?.provider ? `openrouter (${errInfo.provider})` : "openrouter";
            const detail = errInfo?.detail ? scrub(errInfo.detail).slice(0, 300) : undefined;
            throw new KeyError(problem, { model: req.model, provider: providerLabel, detail });
          }
          if (res.status === 429 || res.status >= 500) {
            const immediate = res.status === 429 && dropFlex();
            return {
              ok: false,
              status: String(res.status),
              body: text,
              retryAfterMs: retryAfterMs(res.headers.get("Retry-After"), now()),
              immediate,
            };
          }
          throw new ModelError(scrub(`${res.status}: ${text.slice(0, 500)}`));
        }

        if (!validJson) {
          return { ok: false, status: "invalid json", body: text };
        }
        const data = parsed;
        if (data.error) {
          const code = Number(data.error.code);
          const errInfo = extractOpenRouterError(data.error);
          const problem = classifyKeyProblem(Number.isFinite(code) ? code : 0, errInfo);
          if (problem) {
            const providerLabel = errInfo.provider ? `openrouter (${errInfo.provider})` : "openrouter";
            const detail = errInfo.detail ? scrub(errInfo.detail).slice(0, 300) : undefined;
            throw new KeyError(problem, { model: req.model, provider: providerLabel, detail });
          }
          const status = `provider error ${data.error.code}`;
          const body = String(data.error.message);
          if (code === 429 || code >= 500 || !code) {
            return { ok: false, status, body, immediate: code === 429 && dropFlex() };
          }
          throw new ModelError(`${status}: ${scrub(body).slice(0, 300)}`);
        }

        const choice = data.choices?.[0];
        if (!choice) return { ok: false, status: "empty response", body: text };
        if (choice.finish_reason === "content_filter" || choice.native_finish_reason === "refusal") {
          throw new ModelError(`refused (${choice.native_finish_reason ?? choice.finish_reason})`);
        }

        const m = choice.message ?? {};
        const message: Extract<Message, { role: "assistant" }> = {
          role: "assistant",
          content: m.content ?? null,
          ...(m.tool_calls?.length ? { tool_calls: m.tool_calls } : {}),
          ...(m.reasoning ? { reasoning: m.reasoning } : {}),
          ...(m.reasoning_details?.length ? { reasoning_details: m.reasoning_details } : {}),
        };
        const usage = toUsage(data.usage, req.model);
        const reasoningTokens = optionalTokenCount(data.usage?.completion_tokens_details?.reasoning_tokens);
        return {
          ok: true,
          value: {
            message,
            finishReason: choice.finish_reason ?? null,
            usage,
            telemetry: buildCallTelemetry(usage, message, {
              reasoningTokens,
              latencyMs: now() - startedAt,
              attempts: attempt,
            }),
          },
        };
      },
      signal,
      onRetry,
    );
  }
}
