import { DatabaseSync } from "node:sqlite";
import type { ChatClient, ChatRequest, ChatResponse, ToolCall } from "../src/engine/openrouter";
import { emptyUsage } from "../src/engine/types";
import type { GameRow, SqlDb, SqlStatement } from "../src/server/archive";
import type { GameConfig, GameRun, RunDeps, RunnerStore } from "../src/server/runner";

// Simulates Durable Object alarm scheduling: invokes `run.run()` repeatedly
// while it requests an immediate follow-up alarm (`again <= now()`), stopping
// when the game finishes (`undefined`) or schedules a future alarm (e.g. pause).
export async function driveRun(
  run: GameRun,
  depsFor: (config: GameConfig) => RunDeps,
  now: () => number = Date.now,
): Promise<number | undefined> {
  for (let i = 0; i < 200; i++) {
    const again = await run.run(depsFor, now);
    if (again === undefined || again > now()) return again;
  }
  throw new Error("driveRun exceeded 200 steps");
}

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
  async delete(k: string) {
    this.data.delete(k);
  }
}

// D1's prepare/bind/run/batch over Node's built-in SQLite.
export class LocalD1 implements SqlDb {
  readonly sqlite = new DatabaseSync(":memory:");
  fail = false;
  prepare(sql: string): SqlStatement {
    const db = this;
    const stmt = (values: unknown[]): SqlStatement => ({
      bind: (...v) => stmt(v),
      async run() {
        if (db.fail) throw new Error("D1_ERROR: database unavailable");
        return db.sqlite.prepare(sql).run(...(values as never[]));
      },
      async first<T>() {
        if (db.fail) throw new Error("D1_ERROR: database unavailable");
        return (db.sqlite.prepare(sql).get(...(values as never[])) ?? null) as T | null;
      },
      async all<T>() {
        if (db.fail) throw new Error("D1_ERROR: database unavailable");
        return { results: db.sqlite.prepare(sql).all(...(values as never[])) as T[] };
      },
    });
    return stmt([]);
  }
  async batch(statements: SqlStatement[]) {
    for (const s of statements) await s.run();
  }
  transcripts(): Array<{ game_id: string; json: string }> {
    return this.sqlite.prepare("SELECT * FROM transcripts").all() as never;
  }
  rows(): GameRow[] {
    return this.sqlite.prepare("SELECT * FROM games").all() as unknown as GameRow[];
  }
}
