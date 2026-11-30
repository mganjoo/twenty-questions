import type { GameEvent } from "../engine/types";
import type { NoteEvent } from "./events";

// What a report keeps of its game, so it reads on its own.
export interface ReportSnapshot {
  title: string;
  revid: number;
  guesser: string;
  answerer: string;
  turn?: {
    turn: number;
    kind: "question" | "guess";
    question: string;
    answer: string;
    reason?: string;
    note?: string;
  };
}

// A game as the report sees it: from the runner (live, paused or done) or the archive.
export interface ReportSource {
  title: string;
  revid: number;
  guesser: string;
  answerer: string;
  events: Array<GameEvent | NoteEvent | { type: string }>;
}

export type FeedbackKind = "factual_error";

export interface FeedbackRow {
  id: string;
  created_at: string;
  game_id: string;
  turn: number | null;
  kind: FeedbackKind;
  text: string;
  snapshot_json: string;
  app_version: string;
}

export const MAX_REPORT_CHARS = 1000;

// Null when `turn` isn't an answered turn of the game. Notes come as their own
// events while a game runs and on the question once it's archived.
export function reportSnapshot(g: ReportSource, turn: number | null): ReportSnapshot | null {
  const base: ReportSnapshot = { title: g.title, revid: g.revid, guesser: g.guesser, answerer: g.answerer };
  if (turn === null) return base;
  const e = g.events.find((e): e is GameEvent => (e.type === "question" || e.type === "guess") && (e as GameEvent & { turn: number }).turn === turn);
  if (!e || e.type === "nudge") return null;
  if (e.type === "guess") return { ...base, turn: { turn, kind: "guess", question: e.guess, answer: e.correct ? "correct" : "wrong" } };
  const note = e.note ?? g.events.find((n): n is NoteEvent => n.type === "note" && (n as NoteEvent).turn === turn)?.text;
  return { ...base, turn: { turn, kind: "question", question: e.question, answer: e.answer, reason: e.reason, ...(note ? { note } : {}) } };
}
