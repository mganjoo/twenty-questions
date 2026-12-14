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
import { type ModelPricing, calculateCost, directSpecFor } from "./models";
import type { Usage } from "./types";

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

const BLOCKED_FINISH_REASONS = new Set(["SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII"]);

export interface GoogleOptions extends RetryOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  headers?: Record<string, string>;
}

export interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { id?: string; name: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
  [key: string]: unknown;
}

export interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

function isGeminiPart(d: unknown): d is GeminiPart {
  if (!d || typeof d !== "object" || Array.isArray(d)) return false;
  const o = d as Record<string, unknown>;
  // Reasoning entries from OpenAI, Anthropic, and OpenRouter always carry a `type` discriminator.
  if ("type" in o) return false;
  return (
    o.thought === true ||
    typeof o.thoughtSignature === "string" ||
    typeof o.text === "string" ||
    (typeof o.functionCall === "object" && o.functionCall !== null)
  );
}

function parseToolArgs(raw: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function parseGoogleError(parsed: any): { status: string; message: string; reasons: string[] } {
  const err = parsed?.error ?? {};
  const details = Array.isArray(err.details) ? err.details : [];
  const reasons: string[] = [];
  for (const d of details) {
    if (d && typeof d === "object" && typeof d.reason === "string") reasons.push(d.reason);
  }
  return {
    status: String(err.status ?? ""),
    message: String(err.message ?? ""),
    reasons,
  };
}

export function toUsage(u: any, pricing: ModelPricing): Usage {
  const promptTokens = u?.promptTokenCount ?? 0;
  const cachedTokens = u?.cachedContentTokenCount ?? 0;
  // Gemini bills thinking tokens at the output token rate.
  const completionTokens = (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0);
  const hasTokens = Boolean(u) && (promptTokens > 0 || cachedTokens > 0 || completionTokens > 0);
  const cost = hasTokens
    ? calculateCost(pricing, {
        input: promptTokens - cachedTokens,
        cachedInput: cachedTokens,
        output: completionTokens,
      })
    : 0.005;
  return {
    calls: 1,
    promptTokens,
    completionTokens,
    cachedTokens,
    cost,
  };
}

export function translateMessages(messages: Message[]): {
  systemInstruction?: { parts: [{ text: string }] };
  contents: GeminiContent[];
} {
  const systemParts: string[] = [];
  const contents: GeminiContent[] = [];
  const toolCalls = new Map<string, { name: string; nativeId?: string }>();

  const pushUserPart = (part: GeminiPart) => {
    const last = contents.at(-1);
    if (last && last.role === "user") {
      last.parts.push(part);
    } else {
      contents.push({ role: "user", parts: [part] });
    }
  };

  for (const msg of messages) {
    if (msg.role === "system") {
      if (msg.content) systemParts.push(msg.content);
      continue;
    }
    if (msg.role === "user") {
      pushUserPart({ text: msg.content });
      continue;
    }
    if (msg.role === "tool") {
      const info = toolCalls.get(msg.tool_call_id);
      const name = info?.name ?? "unknown";
      pushUserPart({
        functionResponse: {
          ...(info?.nativeId ? { id: info.nativeId } : {}),
          name,
          response: { output: msg.content },
        },
      });
      continue;
    }
    if (msg.role === "assistant") {
      const geminiParts = (msg.reasoning_details ?? []).filter(isGeminiPart);
      const hasRawFunctionCalls = geminiParts.some((p) => p.functionCall !== undefined);
      const hasRawText = geminiParts.some((p) => p.thought !== true && typeof p.text === "string");
      const parts: GeminiPart[] = [];

      let fcIndex = 0;
      for (const p of geminiParts) {
        if (p.functionCall) {
          // Honour any truncation of msg.tool_calls (e.g. LlmGuesser keeps at most one call)
          // so functionCall and functionResponse counts stay strictly aligned.
          const tc = msg.tool_calls?.[fcIndex];
          if (!tc) continue;
          fcIndex++;
          parts.push(p);
          const nativeId = typeof p.functionCall.id === "string" && p.functionCall.id ? p.functionCall.id : undefined;
          toolCalls.set(tc.id, { name: String(p.functionCall.name || tc.function.name), nativeId });
        } else {
          parts.push(p);
        }
      }

      if (!hasRawText && msg.content) {
        parts.push({ text: msg.content });
      }
      if (!hasRawFunctionCalls && msg.tool_calls?.length) {
        for (const tc of msg.tool_calls) {
          toolCalls.set(tc.id, { name: tc.function.name });
          parts.push({
            functionCall: {
              name: tc.function.name,
              args: parseToolArgs(tc.function.arguments),
            },
          });
        }
      }
      if (!parts.length) {
        parts.push({ text: "" });
      }
      contents.push({ role: "model", parts });
    }
  }

  return {
    ...(systemParts.length ? { systemInstruction: { parts: [{ text: systemParts.join("\n\n") }] } } : {}),
    contents,
  };
}

function thinkingConfigFor(effort?: ReasoningEffort): Record<string, unknown> {
  switch (effort) {
    case undefined:
      return { includeThoughts: true };
    case "none":
      return { thinkingBudget: 0, includeThoughts: false };
    case "low":
      return { thinkingLevel: "LOW", includeThoughts: true };
    case "medium":
      return { thinkingLevel: "MEDIUM", includeThoughts: true };
    case "high":
    case "xhigh":
      return { thinkingLevel: "HIGH", includeThoughts: true };
  }
}

export function buildBody(req: ChatRequest): Record<string, unknown> {
  const { systemInstruction, contents } = translateMessages(req.messages);
  const body: Record<string, unknown> = {
    ...(systemInstruction ? { systemInstruction } : {}),
    contents,
    generationConfig: {
      thinkingConfig: thinkingConfigFor(req.reasoningEffort),
    },
  };
  if (req.tools?.length) {
    body.tools = [
      {
        functionDeclarations: req.tools.map((t) => ({
          name: t.function.name,
          description: t.function.description,
          parametersJsonSchema: t.function.parameters,
        })),
      },
    ];
    body.toolConfig = {
      functionCallingConfig: {
        mode: "AUTO",
      },
    };
  }
  return body;
}

export class GoogleClient implements ChatClient {
  private readonly base: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: GoogleOptions = {}) {
    this.base = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.fetchFn = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async chat(req: ChatRequest, signal?: AbortSignal, onRetry?: (r: RetryInfo) => void): Promise<ChatResponse> {
    const spec = directSpecFor(req.model);
    if (!spec || spec.provider !== "google") {
      throw new InfraError(`model "${req.model}" is not configured for direct Google Gemini calls`);
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...this.opts.headers,
    };
    if (this.opts.apiKey) headers["x-goog-api-key"] = this.opts.apiKey;

    const url = `${this.base}/models/${encodeURIComponent(spec.model)}:generateContent`;
    const payload = JSON.stringify(buildBody(req));

    return runWithRetries(
      withPatience(this.opts, req.patienceMs),
      async ({ signal: attemptSignal, now, scrub, attempt, startedAt }) => {
        let res: Response;
        let text: string;
        try {
          res = await this.fetchFn(url, {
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

        if (!res.ok || parsed?.error) {
          const { status: errStatus, message: errMessage, reasons } = parseGoogleError(parsed);
          const detailText = errMessage || (!validJson ? text : "");
          const code = !res.ok ? res.status : Number(parsed?.error?.code) || 0;
          const problem = classifyKeyProblem(code, {
            codes: [errStatus, ...reasons].filter(Boolean),
            texts: detailText ? [detailText] : [],
          });
          if (problem) {
            throw new KeyError(problem, {
              model: req.model,
              provider: "google",
              detail: detailText ? scrub(detailText).slice(0, 300) : undefined,
            });
          }
          if (res.status === 429 || res.status >= 500) {
            return {
              ok: false,
              status: String(res.status),
              body: text,
              retryAfterMs: retryAfterMs(res.headers.get("Retry-After"), now()),
            };
          }
          if (errStatus === "RESOURCE_EXHAUSTED" || errStatus === "UNAVAILABLE" || errStatus === "INTERNAL" || errStatus === "DEADLINE_EXCEEDED") {
            return {
              ok: false,
              status: errStatus,
              body: errMessage || text,
              retryAfterMs: retryAfterMs(res.headers.get("Retry-After"), now()),
            };
          }
          throw new ModelError(scrub(`${res.status}: ${text.slice(0, 500)}`));
        }

        if (!validJson) {
          return { ok: false, status: "invalid json", body: text };
        }

        const blockReason = parsed.promptFeedback?.blockReason;
        if (typeof blockReason === "string" && blockReason && blockReason !== "BLOCK_REASON_UNSPECIFIED") {
          throw new ModelError(`refused (prompt blocked: ${blockReason})`);
        }

        const candidate = parsed.candidates?.[0];
        if (!candidate) {
          return { ok: false, status: "empty response", body: text };
        }

        const finishReason = typeof candidate.finishReason === "string" ? candidate.finishReason : null;
        if (finishReason && BLOCKED_FINISH_REASONS.has(finishReason)) {
          throw new ModelError(`refused (${finishReason})`);
        }

        const rawParts: GeminiPart[] = [];
        const textParts: string[] = [];
        const thoughtParts: string[] = [];
        const toolCalls: ToolCall[] = [];
        let hasReasoningMeta = false;

        for (const part of candidate.content?.parts ?? []) {
          if (!part || typeof part !== "object") continue;
          rawParts.push(part as GeminiPart);
          if (part.thought === true || typeof part.thoughtSignature === "string") {
            hasReasoningMeta = true;
          }
          if (part.thought === true) {
            if (typeof part.text === "string" && part.text) thoughtParts.push(part.text);
          } else if (typeof part.text === "string") {
            textParts.push(part.text);
          }
          if (part.functionCall && typeof part.functionCall === "object") {
            const id =
              typeof part.functionCall.id === "string" && part.functionCall.id
                ? part.functionCall.id
                : `call_${req.messages.length}_${toolCalls.length}`;
            toolCalls.push({
              id,
              type: "function",
              function: {
                name: String(part.functionCall.name ?? ""),
                arguments: JSON.stringify(part.functionCall.args ?? {}),
              },
            });
          }
        }

        const reasoning = thoughtParts.length ? thoughtParts.join("\n\n") : undefined;
        const message: Extract<Message, { role: "assistant" }> = {
          role: "assistant",
          content: textParts.length ? textParts.join("") : null,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
          ...(reasoning ? { reasoning } : {}),
          ...(hasReasoningMeta ? { reasoning_details: rawParts } : {}),
        };
        const usage = toUsage(parsed.usageMetadata, spec.pricing);
        const reasoningTokens = optionalTokenCount(parsed.usageMetadata?.thoughtsTokenCount);

        return {
          ok: true,
          value: {
            message,
            finishReason,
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
