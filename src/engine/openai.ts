import {
  type ChatClient,
  type ChatRequest,
  type ChatResponse,
  InfraError,
  KeyError,
  type Message,
  ModelError,
  type ReasoningEffort,
  type RetryInfo,
  type RetryOptions,
  SubrequestBudgetError,
  type ToolCall,
  buildCallTelemetry,
  classifyKeyProblem,
  isSubrequestLimitError,
  optionalTokenCount,
  retryAfterMs,
  runWithRetries,
  withPatience,
} from "./chat";
import { type DirectSpec, calculateCost, directSpecFor } from "./models";
import type { Usage } from "./types";

interface Options extends RetryOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
}

type ServiceTier = "flex" | "auto";

// Reasoning items from the Responses API, kept whole (with encrypted_content) so
// a stateless (store: false) conversation can hand them back on the next turn.
const isReasoningItem = (d: unknown): d is { type: "reasoning" } =>
  typeof d === "object" && d !== null && (d as { type?: unknown }).type === "reasoning";

function toInput(messages: Message[]): unknown[] {
  const input: unknown[] = [];
  for (const m of messages) {
    if (m.role === "tool") input.push({ type: "function_call_output", call_id: m.tool_call_id, output: m.content });
    else if (m.role === "user") input.push({ role: "user", content: m.content });
    else if (m.role === "assistant") {
      for (const d of m.reasoning_details ?? []) if (isReasoningItem(d)) input.push(d);
      if (m.content) input.push({ role: "assistant", content: m.content });
      for (const c of m.tool_calls ?? []) {
        input.push({ type: "function_call", call_id: c.id, name: c.function.name, arguments: c.function.arguments });
      }
    }
  }
  return input;
}

function reasoningFor(effort?: ReasoningEffort): Record<string, unknown> {
  switch (effort) {
    case undefined:
      return { summary: "auto" };
    case "none":
      return { effort: "none" };
    case "low":
    case "medium":
    case "high":
    case "xhigh":
      return { effort, summary: "auto" };
  }
}

export function buildResponsesBody(req: ChatRequest, spec: DirectSpec, tier: ServiceTier): Record<string, unknown> {
  const system = req.messages.filter((m) => m.role === "system").map((m) => m.content);
  const body: Record<string, unknown> = {
    model: spec.model,
    store: false,
    input: toInput(req.messages),
    include: ["reasoning.encrypted_content"],
    reasoning: reasoningFor(req.reasoningEffort),
    service_tier: tier,
  };
  if (system.length) body.instructions = system.join("\n\n");
  if (req.tools) {
    body.tools = req.tools.map((t) => ({ type: "function", ...t.function }));
    body.tool_choice = "auto";
    if (req.parallelToolCalls !== undefined) body.parallel_tool_calls = req.parallelToolCalls;
  }
  return body;
}

export function toOpenAIUsage(u: any, spec: DirectSpec, serviceTier: unknown): Usage {
  const promptTokens = u?.input_tokens ?? 0;
  const cachedTokens = u?.input_tokens_details?.cached_tokens ?? 0;
  const completionTokens = u?.output_tokens ?? 0;
  const cost =
    u && (promptTokens > 0 || completionTokens > 0)
      ? calculateCost(spec.pricing, {
          input: promptTokens - cachedTokens,
          cachedInput: cachedTokens,
          output: completionTokens,
          flex: serviceTier === "flex",
        })
      : u
        ? 0
        : 0.005;
  return {
    calls: 1,
    promptTokens,
    completionTokens,
    cachedTokens,
    // OpenAI's input_tokens includes the cached ones; missing usage fails closed.
    cost,
  };
}

function toResponse(data: any, spec: DirectSpec, meta: { latencyMs: number; attempts: number }): ChatResponse {
  const text: string[] = [];
  const toolCalls: ToolCall[] = [];
  const summaries: string[] = [];
  const reasoningItems: unknown[] = [];
  for (const item of data.output ?? []) {
    if (item.type === "message") {
      for (const c of item.content ?? []) {
        if (c.type === "refusal") throw new ModelError(`refused: ${String(c.refusal ?? "").slice(0, 300)}`);
        if (c.type === "output_text") text.push(c.text ?? "");
      }
    } else if (item.type === "function_call") {
      toolCalls.push({ id: item.call_id, type: "function", function: { name: item.name, arguments: item.arguments ?? "" } });
    } else if (item.type === "reasoning") {
      reasoningItems.push(item);
      for (const s of item.summary ?? []) if (s?.text) summaries.push(s.text);
    }
  }
  const incomplete = data.status === "incomplete" ? data.incomplete_details?.reason : undefined;
  if (incomplete === "content_filter") throw new ModelError("refused (content_filter)");
  const content = text.length ? text.join("") : null;
  const reasoning = summaries.join("\n\n");
  const message: Extract<Message, { role: "assistant" }> = {
    role: "assistant",
    content,
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(reasoningItems.length ? { reasoning_details: reasoningItems } : {}),
  };
  const usage = toOpenAIUsage(data.usage, spec, data.service_tier);
  const reasoningTokens = optionalTokenCount(data.usage?.output_tokens_details?.reasoning_tokens);
  return {
    message,
    finishReason: incomplete === "max_output_tokens" ? "length" : toolCalls.length ? "tool_calls" : incomplete ?? "stop",
    usage,
    telemetry: buildCallTelemetry(usage, message, {
      reasoningTokens,
      latencyMs: meta.latencyMs,
      attempts: meta.attempts,
    }),
  };
}

const errorOf = (text: string): { code: string; type: string; message: string; validJson: boolean } => {
  try {
    const e = JSON.parse(text)?.error ?? {};
    return { code: String(e.code ?? ""), type: String(e.type ?? ""), message: String(e.message ?? ""), validJson: true };
  } catch {
    return { code: "", type: "", message: "", validJson: false };
  }
};

export class OpenAIClient implements ChatClient {
  private readonly base: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: Options = {}) {
    this.base = opts.baseUrl ?? "https://api.openai.com/v1";
    this.fetchFn = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async chat(req: ChatRequest, signal?: AbortSignal, onRetry?: (r: RetryInfo) => void): Promise<ChatResponse> {
    const spec = directSpecFor(req.model);
    if (!spec || spec.provider !== "openai") throw new InfraError(`no direct OpenAI spec for model "${req.model}"`);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.opts.apiKey) headers.Authorization = `Bearer ${this.opts.apiKey}`;
    // Flex first; a 429 there moves the call to the default tier at once.
    let tier: ServiceTier = req.tier === "standard" ? "auto" : "flex";

    return runWithRetries(
      withPatience(this.opts, req.patienceMs),
      async ({ signal: attemptSignal, now, scrub, attempt, startedAt }) => {
        let res: Response;
        let text: string;
        try {
          res = await this.fetchFn(`${this.base}/responses`, {
            method: "POST",
            headers,
            body: JSON.stringify(buildResponsesBody(req, spec, tier)),
            signal: attemptSignal,
          });
          text = await res.text();
        } catch (e) {
          if (isSubrequestLimitError(e)) throw e instanceof SubrequestBudgetError ? e : new SubrequestBudgetError();
          if (signal?.aborted) throw e;
          return { ok: false, status: "network", body: (e as Error).message };
        }

        if (!res.ok) {
          const err = errorOf(text);
          const detailText = err.message || (!err.validJson ? text : "");
          const problem = classifyKeyProblem(res.status, {
            codes: [err.code, err.type].filter(Boolean),
            texts: detailText ? [detailText] : [],
          });
          if (problem) {
            throw new KeyError(problem, {
              model: req.model,
              provider: "openai",
              detail: detailText ? scrub(detailText).slice(0, 300) : undefined,
            });
          }
          if (res.status === 429 || res.status >= 500) {
            const immediate = res.status === 429 && tier === "flex";
            if (immediate) tier = "auto";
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

        let data: any;
        try {
          data = JSON.parse(text);
        } catch {
          return { ok: false, status: "bad json", body: text };
        }
        if (data.status === "failed") {
          const e = data.error ?? {};
          const code = String(e.code ?? "");
          const type = String(e.type ?? "");
          const body = String(e.message ?? "");
          const problem = classifyKeyProblem(0, {
            codes: [code, type].filter(Boolean),
            texts: body ? [body] : [],
          });
          if (problem) {
            throw new KeyError(problem, {
              model: req.model,
              provider: "openai",
              detail: body ? scrub(body).slice(0, 300) : undefined,
            });
          }
          const status = `response failed ${code}`;
          if (code === "server_error" || code === "rate_limit_exceeded") return { ok: false, status, body };
          throw new ModelError(`${status}: ${scrub(body).slice(0, 300)}`);
        }
        return { ok: true, value: toResponse(data, spec, { latencyMs: now() - startedAt, attempts: attempt }) };
      },
      signal,
      onRetry,
    );
  }
}
