import type { Message } from "../../../src/engine/openrouter";
import { ANSWER_TEXT, CORRECTION, MALFORMED_CALL, NUDGE } from "../../../src/engine/rules";
import type { GameResult } from "../../../src/engine/types";
import type { DebugAnswerTurn, DebugGame, GameListing, LiveGameListing, LiveGameStatus, ThingListing } from "../../../src/server/archive";
import type { FeedbackRow } from "../../../src/server/feedback";

export type { DebugAnswerTurn, DebugGame, FeedbackRow, GameListing, LiveGameListing, LiveGameStatus, ThingListing };

export type Load<T> =
  | { kind: "loading" }
  | { kind: "restricted"; reload?: boolean }
  | { kind: "error"; status: number }
  | { kind: "ok"; data: T };

export async function load<T>(path: string, fetchFn: typeof fetch = fetch): Promise<Load<T>> {
  let r: Response;
  try {
    // Don't follow a Cloudflare Access login redirect inside fetch (which fails CORS); surface it cleanly instead.
    r = await fetchFn(path, { redirect: "manual" });
  } catch {
    return { kind: "error", status: 0 };
  }
  if (r.type === "opaqueredirect") return { kind: "restricted", reload: true };
  // Always read the body, so the response is done with.
  const body = (await r.json().catch(() => null)) as unknown;
  if (r.status === 401 || r.status === 403) return { kind: "restricted" };
  if (!r.ok || body === null) return { kind: "error", status: r.status };
  return { kind: "ok", data: body as T };
}

export interface Shaped {
  guesser: Message[];
  answerer: { system: string | null; turns: DebugAnswerTurn[] };
  // True when rebuilt from result events because no transcript was kept.
  rebuilt: boolean;
}

const call = (id: string, name: string, args: unknown): Message => ({
  role: "assistant",
  content: null,
  tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
});

const withReasoning = (m: Message, reasoning?: string): Message => (reasoning && m.role === "assistant" ? { ...m, reasoning } : m);

// Older games kept only their events. This rebuilds roughly what each model
// said from them: the order of commands and rejected replies inside a turn is lost.
export function fromEvents(result: Pick<GameResult, "events">): Shaped {
  const guesser: Message[] = [];
  const turns: DebugAnswerTurn[] = [];
  result.events.forEach((e, i) => {
    if (e.type === "nudge") {
      guesser.push({ role: "assistant", content: e.text }, { role: "user", content: NUDGE });
      return;
    }
    const id = `e${i}`;
    if (e.type === "guess") {
      guesser.push(withReasoning(call(id, "make_guess", { guess: e.guess }), e.guesserReasoning), {
        role: "tool",
        tool_call_id: id,
        content: e.correct ? "Correct." : "No, that's not it.",
      });
      return;
    }
    guesser.push(withReasoning(call(id, "ask_question", { question: e.question }), e.guesserReasoning), {
      role: "tool",
      tool_call_id: id,
      content: `${ANSWER_TEXT[e.answer]}.`,
    });
    const messages: Message[] = [{ role: "user", content: e.question }];
    e.commands.forEach((c, j) => {
      messages.push(call(`${id}c${j}`, "bash", { command: c.command }), { role: "tool", tool_call_id: `${id}c${j}`, content: c.output });
    });
    for (const r of e.rejectedReplies) messages.push({ role: "assistant", content: r }, { role: "user", content: CORRECTION });
    messages.push({ role: "assistant", content: `${ANSWER_TEXT[e.answer]}\n${e.reason}` });
    turns.push({ turn: e.turn, question: e.question, answer: e.answer, messages });
  });
  return { guesser, answerer: { system: null, turns }, rebuilt: true };
}

export function shape(g: DebugGame): Shaped {
  if (!g.transcript) return fromEvents(g.result);
  return { guesser: g.transcript.guesser, answerer: g.transcript.answerer, rebuilt: false };
}

// "Turn 7 · Is it a living person? → yes". A turn the game ended inside has no answer.
export function turnLabel(t: DebugAnswerTurn): string {
  const answer = t.answer ? ANSWER_TEXT[t.answer as keyof typeof ANSWER_TEXT] ?? t.answer : "no answer";
  return `${t.turn === null ? "Turn ?" : `Turn ${t.turn}`} · ${t.question} → ${answer.toLowerCase()}`;
}

// What the engine pushed back on: the reply it couldn't use and its own
// correction or nudge right after.
export type Mark = "rejected" | "correction" | "nudge";

export function marks(messages: Message[]): Array<Mark | null> {
  const out: Array<Mark | null> = messages.map(() => null);
  messages.forEach((m, i) => {
    const pushback = (m.role === "user" && (m.content === CORRECTION || m.content === NUDGE)) || (m.role === "tool" && m.content === MALFORMED_CALL);
    if (!pushback) return;
    out[i] = m.content === CORRECTION ? "correction" : "nudge";
    const prev = messages[i - 1];
    if (prev?.role === "assistant") out[i - 1] = "rejected";
  });
  return out;
}

// Pretty JSON when it parses, else the raw string.
export function prettyArgs(args: string): string {
  try {
    return JSON.stringify(JSON.parse(args), null, 2);
  } catch {
    return args;
  }
}

// A bash call's command, so it can show as a code block instead of JSON.
export function bashCommand(name: string, args: string): string | null {
  if (name !== "bash") return null;
  try {
    const c = (JSON.parse(args) as { command?: unknown }).command;
    return typeof c === "string" ? c : null;
  } catch {
    return null;
  }
}

export const preview = (s: string, n = 120) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

export const lineCount = (s: string) => (s ? s.split("\n").length : 0);

// Groups listed things by category, categories alphabetical, things in the API's order (most recent first).
export function byCategory(things: ThingListing[]): Array<[string, ThingListing[]]> {
  const m = new Map<string, ThingListing[]>();
  for (const t of things) m.set(t.category, [...(m.get(t.category) ?? []), t]);
  return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
}

// The game a search names exactly, if any.
export const exactMatch = (q: string, games: GameListing[]) => games.find((g) => g.id === q.trim()) ?? null;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isGameUuid = (q: string) => UUID_RE.test(q.trim());

// Games from /api/debug/live that are not yet archived in D1.
export const inProgress = (games: readonly LiveGameListing[]): LiveGameListing[] => games.filter((g) => g.status !== "archived");
