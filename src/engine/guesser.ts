import { ANSWER_TEXT, MALFORMED_CALL, MAX_NUDGES, MAX_TURNS, NUDGE } from "./rules";
import {
  REASONING_EFFORTS,
  type ChatClient,
  type Message,
  ModelError,
  type ReasoningEffort,
  type Tool,
  type ToolCall,
  buildCallTelemetry,
  isReasoningEffort,
} from "./chat";
import { emptyUsage, addUsage, type GameEvent, type GuesserCall, type GuesserCallKind, type NudgeEvent, type Usage } from "./types";

export interface EffortStep {
  // 1-indexed turn number where `effort` takes effect (must be integer >= 2).
  fromTurn: number;
  effort: ReasoningEffort;
}

export interface EffortSchedule {
  initial: ReasoningEffort;
  steps: readonly EffortStep[];
}

// Parses a turn-based reasoning effort schedule like "medium>high@10" or "low>medium@6>high@12".
// Semantics: `initial` applies for turns < steps[0].fromTurn; each step applies from `fromTurn` onward.
export function parseEffortSchedule(raw: string): EffortSchedule {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("effort schedule cannot be empty");
  const parts = trimmed.split(">");
  if (parts.length < 2) {
    throw new Error(`invalid effort schedule "${raw}": expected "<effort>><effort>@<turn>" (e.g. "medium>high@10")`);
  }
  const initial = parts[0]!.trim();
  if (!isReasoningEffort(initial)) {
    throw new Error(
      `invalid initial reasoning effort "${initial}" in schedule "${raw}" (expected one of: ${REASONING_EFFORTS.join(", ")})`,
    );
  }
  const steps: EffortStep[] = [];
  let prevTurn = 1;
  let prevEffort: ReasoningEffort = initial;
  for (const part of parts.slice(1)) {
    const seg = part.trim();
    const match = /^([a-z]+)@(\d+)$/.exec(seg);
    if (!match) {
      throw new Error(`invalid effort schedule step "${seg}" in "${raw}" (expected "<effort>@<turn>", e.g. "high@10")`);
    }
    const effort = match[1]!;
    const fromTurn = Number(match[2]!);
    if (!isReasoningEffort(effort)) {
      throw new Error(
        `invalid reasoning effort "${effort}" in schedule "${raw}" (expected one of: ${REASONING_EFFORTS.join(", ")})`,
      );
    }
    if (!Number.isInteger(fromTurn) || fromTurn < 2) {
      throw new Error(`invalid switch turn ${fromTurn} in schedule "${raw}" (must be an integer >= 2)`);
    }
    if (fromTurn <= prevTurn) {
      throw new Error(`schedule "${raw}" switch turns must be strictly increasing (got @${fromTurn} after @${prevTurn})`);
    }
    if (effort === prevEffort) {
      throw new Error(`schedule "${raw}" has redundant transition to "${effort}" at turn ${fromTurn}`);
    }
    steps.push({ fromTurn, effort });
    prevTurn = fromTurn;
    prevEffort = effort;
  }
  return { initial, steps };
}

export function normalizeEffortSchedule(schedule: EffortSchedule | string): EffortSchedule {
  if (typeof schedule === "string") return parseEffortSchedule(schedule);
  if (!isReasoningEffort(schedule.initial)) {
    throw new Error(`invalid initial reasoning effort "${String(schedule.initial)}" in effort schedule`);
  }
  if (!Array.isArray(schedule.steps) || schedule.steps.length === 0) {
    throw new Error("effort schedule must include at least one turn transition step");
  }
  const steps: EffortStep[] = [];
  let prevTurn = 1;
  let prevEffort: ReasoningEffort = schedule.initial;
  for (const s of schedule.steps) {
    if (!isReasoningEffort(s.effort)) {
      throw new Error(`invalid reasoning effort "${String(s.effort)}" in effort schedule`);
    }
    if (!Number.isInteger(s.fromTurn) || s.fromTurn < 2) {
      throw new Error(`invalid switch turn ${String(s.fromTurn)} in effort schedule (must be an integer >= 2)`);
    }
    if (s.fromTurn <= prevTurn) {
      throw new Error(`effort schedule switch turns must be strictly increasing (got @${s.fromTurn} after @${prevTurn})`);
    }
    if (s.effort === prevEffort) {
      throw new Error(`effort schedule has redundant transition to "${s.effort}" at turn ${s.fromTurn}`);
    }
    steps.push({ fromTurn: s.fromTurn, effort: s.effort });
    prevTurn = s.fromTurn;
    prevEffort = s.effort;
  }
  return { initial: schedule.initial, steps };
}

export function formatEffortSchedule(schedule: EffortSchedule | string): string {
  const s = normalizeEffortSchedule(schedule);
  return `${s.initial}${s.steps.map((step) => `>${step.effort}@${step.fromTurn}`).join("")}`;
}

// Filesystem- and shell-safe injective slug for gameId / result filenames.
export function effortScheduleSlug(schedule: EffortSchedule | string): string {
  const s = normalizeEffortSchedule(schedule);
  return `sched-${s.initial}-${s.steps.map((step) => `t${step.fromTurn}-${step.effort}`).join("-")}`;
}

export function resolveScheduledEffort(schedule: EffortSchedule, turn: number): ReasoningEffort {
  let effort = schedule.initial;
  for (const step of schedule.steps) {
    if (turn >= step.fromTurn) effort = step.effort;
    else break;
  }
  return effort;
}

export type GuesserAction =
  | { kind: "question"; text: string; reasoning?: string }
  | { kind: "guess"; text: string; reasoning?: string };

export interface Guesser {
  next(input: string, onNudge?: (e: NudgeEvent) => void): Promise<GuesserAction>;
}

export function guesserSystem(maxTurns = MAX_TURNS): string {
  return `You are playing 20 Questions as the guesser. The other player is thinking of something and you must identify it in at most ${maxTurns} turns.

Use exactly one tool per turn:
- ask_question: ask a single yes/no question.
- make_guess: name the specific thing you think it is.

Both tools use a turn; a wrong guess costs a turn just like a question.
The other player only ever answers Yes, No, Not sure, or Invalid question, and may not always be right. Every answer costs a turn, including Not sure, and a question that isn't a yes/no question gets "Invalid question".
Questions about the lexicographic properties of the subject's name (letters, syllables, word count, or alphabetical order) are NOT allowed.
You have no access to search or external tools; rely on your own knowledge.`;
}

export const GUESSER_SYSTEM = guesserSystem();

const stringParam = (name: string) => ({
  type: "object",
  properties: { [name]: { type: "string" } },
  required: [name],
  additionalProperties: false,
});

export const GUESSER_TOOLS: Tool[] = [
  {
    type: "function",
    function: {
      name: "ask_question",
      description: "Ask one yes/no question about the secret thing. Uses one turn.",
      parameters: stringParam("question"),
    },
  },
  {
    type: "function",
    function: {
      name: "make_guess",
      description: "Guess what the secret thing is. Uses one turn; the game ends if correct.",
      parameters: stringParam("guess"),
    },
  },
];

export function openingMessage(category: string | null, maxTurns = MAX_TURNS): string {
  const what = category ? `something in the category: ${category}` : "something";
  return `I'm thinking of ${what}. Start asking. You have ${maxTurns} turns.`;
}

export function remainingNote(turn: number, maxTurns = MAX_TURNS): string {
  const left = maxTurns - turn;
  if (left <= 0) return "";
  if (left === 1) return " (1 turn left: this is your last chance to guess.)";
  return ` (${left} turns left.)`;
}

// What a guesser taking over a game mid-way is told: the game so far as plain
// text, so no other vendor's reasoning blocks or tool-call ids reach it.
export function handoffBrief(category: string | null, events: readonly GameEvent[], maxTurns = MAX_TURNS): string {
  const lines: string[] = [];
  for (const e of events) {
    if (e.type === "question") lines.push(`${e.turn}. Q: ${e.question} -> ${ANSWER_TEXT[e.answer]}.`);
    else if (e.type === "guess") lines.push(`${e.turn}. Guess: ${e.guess} -> ${e.correct ? "Yes, that's it." : "No, that's not it."}`);
  }
  if (!lines.length) return openingMessage(category, maxTurns);
  return `${openingMessage(category, maxTurns)}\n\nThe game so far:\n${lines.join("\n")}\n\nYour move.${remainingNote(lines.length, maxTurns)}`;
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw || "{}");
  } catch {
    return {};
  }
}

// Routed Gemini signs each tool call in its own reasoning_details entry, so a
// discarded call's entry goes too. Matching the discarded ids, not the kept ones,
// leaves other entries with ids of their own (OpenAI reasoning items) alone.
function dropDetails(message: Message, dropped: readonly ToolCall[]): void {
  if (message.role !== "assistant" || !message.reasoning_details) return;
  const ids = new Set<unknown>(dropped.map((c) => c.id));
  message.reasoning_details = message.reasoning_details.filter((d) => !ids.has((d as { id?: unknown } | null)?.id));
}

export interface GuesserSnapshot {
  usage: Usage;
  messages: Message[];
  pendingCallId: string | null;
  calls?: GuesserCall[];
  turn?: number;
}

export class LlmGuesser implements Guesser {
  usage = emptyUsage();
  calls: GuesserCall[] = [];
  messages: Message[];
  turn = 0;
  private pendingCallId: string | null = null;

  snapshot(): GuesserSnapshot {
    return structuredClone({
      usage: this.usage,
      messages: this.messages,
      pendingCallId: this.pendingCallId,
      calls: this.calls,
      turn: this.turn,
    });
  }

  restore(s: GuesserSnapshot): this {
    const cloned = structuredClone(s);
    this.usage = cloned.usage;
    this.messages = cloned.messages;
    this.pendingCallId = cloned.pendingCallId;
    this.calls = cloned.calls ?? [];
    this.turn = cloned.turn ?? 0;
    return this;
  }

  // Carries on another guesser's usage; the game so far goes in as handoffBrief.
  carryOver(from: Pick<GuesserSnapshot, "usage" | "calls" | "turn">): this {
    this.usage = structuredClone(from.usage);
    this.calls = from.calls ? structuredClone(from.calls) : [];
    this.turn = from.turn ?? 0;
    return this;
  }

  readonly effortSchedule?: EffortSchedule;

  constructor(
    private readonly client: ChatClient,
    readonly model: string,
    private readonly signal?: AbortSignal,
    readonly effort?: ReasoningEffort,
    readonly maxTurns = MAX_TURNS,
    effortSchedule?: EffortSchedule | string,
  ) {
    if (effort !== undefined && effortSchedule !== undefined) {
      throw new Error("LlmGuesser cannot specify both a fixed effort and an effortSchedule");
    }
    if (effortSchedule !== undefined) {
      this.effortSchedule = normalizeEffortSchedule(effortSchedule);
    }
    this.messages = [{ role: "system", content: guesserSystem(maxTurns) }];
  }

  async next(input: string, onNudge?: (e: NudgeEvent) => void): Promise<GuesserAction> {
    if (this.pendingCallId) {
      this.messages.push({ role: "tool", tool_call_id: this.pendingCallId, content: input });
      this.pendingCallId = null;
    } else {
      this.messages.push({ role: "user", content: input });
    }
    const turn = this.turn + 1;
    const turnEffort = this.effortSchedule ? resolveScheduledEffort(this.effortSchedule, turn) : this.effort;
    let nextKind: GuesserCallKind = "turn";
    for (let nudges = 0; ; nudges++) {
      const startedAt = Date.now();
      const res = await this.client.chat(
        {
          model: this.model,
          messages: this.messages,
          tools: GUESSER_TOOLS,
          parallelToolCalls: false,
          ...(turnEffort !== undefined ? { reasoningEffort: turnEffort } : {}),
        },
        this.signal,
      );
      addUsage(this.usage, res.usage);
      const telemetry =
        res.telemetry ??
        buildCallTelemetry(res.usage, res.message, {
          latencyMs: Date.now() - startedAt,
          attempts: 1,
        });
      const kind: GuesserCallKind = nextKind === "turn" && (telemetry.attempts ?? 1) > 1 ? "retry" : nextKind;
      this.calls.push({
        turn,
        kind,
        promptTokens: res.usage.promptTokens,
        completionTokens: res.usage.completionTokens,
        cachedTokens: res.usage.cachedTokens,
        ...(telemetry.reasoningTokens !== undefined ? { reasoningTokens: telemetry.reasoningTokens } : {}),
        cost: res.usage.cost,
        latencyMs: telemetry.latencyMs,
        toolCallArgsBytes: telemetry.toolCallArgsBytes,
        reasoningTextBytes: telemetry.reasoningTextBytes,
        reasoningDetailsBytes: telemetry.reasoningDetailsBytes,
      });
      const calls = res.message.tool_calls ?? [];
      const keep = calls.slice(0, 1);
      this.messages.push({ ...res.message, ...(calls.length ? { tool_calls: keep } : {}) });
      if (calls.length > 1) dropDetails(this.messages.at(-1)!, calls.slice(1));
      const call = keep[0];
      const reasoning = res.message.reasoning ?? undefined;
      if (call) {
        const args = parseArgs(call.function.arguments);
        this.pendingCallId = call.id;
        if (call.function.name === "ask_question" && typeof args.question === "string") {
          this.turn = turn;
          return { kind: "question", text: args.question, reasoning };
        }
        if (call.function.name === "make_guess" && typeof args.guess === "string") {
          this.turn = turn;
          return { kind: "guess", text: args.guess, reasoning };
        }
        this.messages.push({ role: "tool", tool_call_id: call.id, content: MALFORMED_CALL });
        this.pendingCallId = null;
        nextKind = "retry";
      } else {
        this.messages.push({ role: "user", content: NUDGE });
        nextKind = "nudge";
      }
      onNudge?.({ type: "nudge", text: res.message.content ?? "" });
      if (nudges + 1 >= MAX_NUDGES) throw new ModelError("guesser stopped calling its tools");
    }
  }
}
