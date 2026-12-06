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
  type Tool,
  type ToolCall,
  UnavailableError,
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

// OpenRouter may answer a key that hit its own limit with 403 "Key limit exceeded".
const keyProblem = (code: number, text = ""): KeyProblem | null =>
  code === 401 ? "key_invalid" : code === 402 || (code === 403 && /key limit/i.test(text)) ? "key_out_of_credit" : null;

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
function sanitizeMessages(messages: Message[]): Message[] {
  return messages.map((m) =>
    m.role === "assistant" && m.content == null && !m.tool_calls?.length ? { ...m, content: "" } : m,
  );
}

export function buildBody(req: ChatRequest, provider: ProviderPin | undefined = providerFor(req.model, req.tier)): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: req.model,
    messages: withCacheMarker(req.model, sanitizeMessages(req.messages)),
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
      async ({ signal: attemptSignal, now, scrub }) => {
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
          if (signal?.aborted) throw e;
          return { ok: false, status: "network", body: (e as Error).message };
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

        let message = "";
        try {
          message = String(JSON.parse(text)?.error?.message ?? "");
        } catch {}
        const problem = keyProblem(res.status, message);
        if (problem) throw new KeyError(problem);
        if (!res.ok) throw new ModelError(scrub(`${res.status}: ${text.slice(0, 500)}`));

        const data = JSON.parse(text);
        if (data.error) {
          const code = Number(data.error.code);
          const problem = keyProblem(code, String(data.error.message ?? ""));
          if (problem) throw new KeyError(problem);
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
        return {
          ok: true,
          value: {
            message: {
              role: "assistant",
              content: m.content ?? null,
              ...(m.tool_calls?.length ? { tool_calls: m.tool_calls } : {}),
              ...(m.reasoning ? { reasoning: m.reasoning } : {}),
              ...(m.reasoning_details?.length ? { reasoning_details: m.reasoning_details } : {}),
            },
            finishReason: choice.finish_reason ?? null,
            usage: toUsage(data.usage, req.model),
          },
        };
      },
      signal,
      onRetry,
    );
  }
}
