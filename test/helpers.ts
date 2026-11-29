import type { ChatClient, ChatRequest, ChatResponse, ToolCall } from "../src/engine/openrouter";
import { emptyUsage } from "../src/engine/types";
import type { RunnerStore } from "../src/server/runner";

let n = 0;
export const toolCall = (name: string, args: Record<string, unknown>): ToolCall => ({
  id: `call_${++n}`,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

export const reply = (content: string | null, tool_calls?: ToolCall[], cost = 0.001): ChatResponse => ({
  message: { role: "assistant", content, ...(tool_calls ? { tool_calls } : {}) },
  finishReason: tool_calls ? "tool_calls" : "stop",
  usage: { ...emptyUsage(), calls: 1, promptTokens: 100, completionTokens: 10, cost },
});

export class ScriptedClient implements ChatClient {
  readonly requests: ChatRequest[] = [];
  constructor(private readonly script: Array<ChatResponse | ((req: ChatRequest) => ChatResponse)>) {}
  async chat(req: ChatRequest): Promise<ChatResponse> {
    this.requests.push(structuredClone(req));
    const next = this.script.shift();
    if (!next) throw new Error("script exhausted");
    return typeof next === "function" ? next(req) : next;
  }
}

export class MemoryStore implements RunnerStore {
  readonly data = new Map<string, unknown>();
  async get<T>(k: string) {
    return structuredClone(this.data.get(k)) as T | undefined;
  }
  async put(k: string, v: unknown) {
    this.data.set(k, structuredClone(v));
  }
  async list<T>(prefix: string) {
    const keys = [...this.data.keys()].filter((k) => k.startsWith(prefix)).sort();
    return new Map(keys.map((k) => [k, structuredClone(this.data.get(k)) as T]));
  }
}
