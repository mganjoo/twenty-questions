import {
  type ChatClient,
  type ChatRequest,
  type ChatResponse,
  InfraError,
  KeyError,
  type Message,
  ModelError,
  type RetryInfo,
  type RetryOptions,
  SubrequestBudgetError,
  type ToolCall,
  buildCallTelemetry,
  classifyKeyProblem,
  isSubrequestLimitError,
  retryAfterMs,
  runWithRetries,
  withPatience,
} from "./chat";
import { type ModelPricing, calculateCost, directSpecFor } from "./models";
import type { Usage } from "./types";

const DEFAULT_BASE_URL = "https://api.anthropic.com/v1";
const ANTHROPIC_VERSION = "2023-06-01";
export const DEFAULT_MAX_TOKENS = 8192;

export interface AnthropicOptions extends RetryOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  headers?: Record<string, string>;
  maxTokens?: number;
}

type AnthropicContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string }
  | Record<string, unknown>;

interface AnthropicMessage {
  role: "user" | "assistant";
  content: string | AnthropicContentBlock[];
}

function isAnthropicThinkingBlock(block: unknown): block is Record<string, unknown> {
  if (!block || typeof block !== "object") return false;
  const type = (block as { type?: unknown }).type;
  return type === "thinking" || type === "redacted_thinking";
}

function parseToolInput(raw: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function toUsage(u: any, pricing: ModelPricing): Usage {
  const input = u?.input_tokens ?? 0;
  const cachedInput = u?.cache_read_input_tokens ?? 0;
  const cacheWrite = u?.cache_creation_input_tokens ?? 0;
  const output = u?.output_tokens ?? 0;
  const hasTokens = input > 0 || cachedInput > 0 || cacheWrite > 0 || output > 0;
  const cost = hasTokens ? calculateCost(pricing, { input, cachedInput, cacheWrite, output }) : 0.005;
  return {
    calls: 1,
    promptTokens: input + cachedInput + cacheWrite,
    completionTokens: output,
    cachedTokens: cachedInput,
    cost,
  };
}

export function translateMessages(messages: Message[]): { system?: string; messages: AnthropicMessage[] } {
  const systemParts: string[] = [];
  const out: AnthropicMessage[] = [];

  const pushUserBlock = (block: AnthropicContentBlock) => {
    const last = out.at(-1);
    if (last && last.role === "user") {
      if (typeof last.content === "string") {
        last.content = last.content ? [{ type: "text", text: last.content }, block] : [block];
      } else {
        last.content.push(block);
      }
    } else {
      out.push({ role: "user", content: [block] });
    }
  };

  for (const msg of messages) {
    if (msg.role === "system") {
      if (msg.content) systemParts.push(msg.content);
      continue;
    }
    if (msg.role === "tool") {
      pushUserBlock({ type: "tool_result", tool_use_id: msg.tool_call_id, content: msg.content });
      continue;
    }
    if (msg.role === "user") {
      const last = out.at(-1);
      if (last && last.role === "user") {
        if (msg.content) pushUserBlock({ type: "text", text: msg.content });
      } else {
        out.push({ role: "user", content: msg.content });
      }
      continue;
    }
    if (msg.role === "assistant") {
      // Assistant message: preserve thinking/redacted_thinking blocks verbatim before text and tool_use.
      const blocks: AnthropicContentBlock[] = [];
      if (msg.reasoning_details?.length) {
        for (const b of msg.reasoning_details) {
          if (isAnthropicThinkingBlock(b)) blocks.push(b);
        }
      }
      if (msg.content) blocks.push({ type: "text", text: msg.content });
      if (msg.tool_calls?.length) {
        for (const tc of msg.tool_calls) {
          blocks.push({
            type: "tool_use",
            id: tc.id,
            name: tc.function.name,
            input: parseToolInput(tc.function.arguments),
          });
        }
      }
      out.push({ role: "assistant", content: blocks.length ? blocks : "" });
    }
  }

  return {
    ...(systemParts.length ? { system: systemParts.join("\n\n") } : {}),
    messages: out,
  };
}

export function buildBody(req: ChatRequest, model: string, maxTokens = DEFAULT_MAX_TOKENS): Record<string, unknown> {
  const { system, messages } = translateMessages(req.messages);
  const body: Record<string, unknown> = {
    model,
    max_tokens: maxTokens,
    cache_control: { type: "ephemeral" },
    ...(system !== undefined ? { system } : {}),
    messages,
  };
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
    }));
    body.tool_choice = {
      type: "auto",
      ...(req.parallelToolCalls === false ? { disable_parallel_tool_use: true } : {}),
    };
  }
  switch (req.reasoningEffort) {
    case undefined:
      break;
    case "none":
      body.thinking = { type: "disabled" };
      break;
    case "low":
    case "medium":
    case "high":
      body.thinking = { type: "adaptive" };
      body.output_config = { effort: req.reasoningEffort };
      break;
    case "xhigh":
      body.thinking = { type: "adaptive" };
      body.output_config = { effort: "max" };
      break;
  }
  return body;
}

export class AnthropicClient implements ChatClient {
  private readonly base: string;
  private readonly fetchFn: typeof fetch;
  private readonly maxTokens: number;

  constructor(private readonly opts: AnthropicOptions = {}) {
    this.base = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.fetchFn = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
  }

  async chat(req: ChatRequest, signal?: AbortSignal, onRetry?: (r: RetryInfo) => void): Promise<ChatResponse> {
    const spec = directSpecFor(req.model);
    if (!spec || spec.provider !== "anthropic") {
      throw new InfraError(`model "${req.model}" is not configured for direct Anthropic calls`);
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "anthropic-version": ANTHROPIC_VERSION,
      ...this.opts.headers,
    };
    if (this.opts.apiKey) headers["x-api-key"] = this.opts.apiKey;

    const payload = JSON.stringify(buildBody(req, spec.model, this.maxTokens));

    return runWithRetries(
      withPatience(this.opts, req.patienceMs),
      async ({ signal: attemptSignal, now, scrub, attempt, startedAt }) => {
        let res: Response;
        let text: string;
        try {
          res = await this.fetchFn(`${this.base}/messages`, {
            method: "POST",
            headers,
            body: payload,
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

        if (!res.ok || parsed?.type === "error") {
          const errType = String(parsed?.error?.type ?? "");
          const errMessage = String(parsed?.error?.message ?? "");
          const detailText = errMessage || (!validJson ? text : "");
          const problem = classifyKeyProblem(res.ok ? 0 : res.status, {
            codes: errType ? [errType] : [],
            texts: detailText ? [detailText] : [],
          });
          if (problem) {
            throw new KeyError(problem, {
              model: req.model,
              provider: "anthropic",
              detail: detailText ? scrub(detailText).slice(0, 300) : undefined,
            });
          }
          if (res.status === 429 || res.status === 529 || res.status >= 500) {
            return {
              ok: false,
              status: String(res.status),
              body: text,
              retryAfterMs: retryAfterMs(res.headers.get("Retry-After"), now()),
            };
          }
          if (errType === "rate_limit_error" || errType === "overloaded_error" || errType === "api_error") {
            return {
              ok: false,
              status: errType,
              body: errMessage || text,
              retryAfterMs: retryAfterMs(res.headers.get("Retry-After"), now()),
            };
          }
          throw new ModelError(scrub(`${res.status}: ${text.slice(0, 500)}`));
        }

        if (!validJson) {
          return { ok: false, status: "invalid json", body: text };
        }

        if (!Array.isArray(parsed?.content)) {
          return { ok: false, status: "empty response", body: text };
        }

        if (parsed.stop_reason === "refusal") {
          const category = parsed.stop_details?.category;
          throw new ModelError(category ? `refused (refusal: ${category})` : "refused (refusal)");
        }

        const textParts: string[] = [];
        const toolCalls: ToolCall[] = [];
        const thinkingParts: string[] = [];
        const reasoningDetails: unknown[] = [];

        for (const block of parsed.content) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "text" && typeof block.text === "string") {
            textParts.push(block.text);
          } else if (block.type === "tool_use") {
            toolCalls.push({
              id: String(block.id ?? ""),
              type: "function",
              function: {
                name: String(block.name ?? ""),
                arguments: JSON.stringify(block.input ?? {}),
              },
            });
          } else if (block.type === "thinking") {
            reasoningDetails.push(block);
            if (typeof block.thinking === "string" && block.thinking) {
              thinkingParts.push(block.thinking);
            }
          } else if (block.type === "redacted_thinking") {
            reasoningDetails.push(block);
          }
        }

        const reasoning = thinkingParts.length ? thinkingParts.join("\n\n") : undefined;
        const message: Extract<Message, { role: "assistant" }> = {
          role: "assistant",
          content: textParts.length ? textParts.join("") : null,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
          ...(reasoning ? { reasoning } : {}),
          ...(reasoningDetails.length ? { reasoning_details: reasoningDetails } : {}),
        };
        const usage = toUsage(parsed.usage, spec.pricing);

        return {
          ok: true,
          value: {
            message,
            finishReason: parsed.stop_reason ?? null,
            usage,
            telemetry: buildCallTelemetry(usage, message, {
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
