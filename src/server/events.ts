import type { Category, GameEvent, GameResult, Side } from "../engine/types";

// What `GET /api/games/<id>/events` sends, one per SSE message. Each message's
// `id:` is its index in the game, so a reconnecting EventSource resumes with
// Last-Event-ID. The stream closes after the `result` message.

export interface StartEvent {
  type: "start";
  id: string;
  title: string;
  category: Category;
  revealCategory: boolean;
  guesser: string;
  answerer: string;
}

// Sent when a side starts working on its move; the next question, guess or
// nudge event says what it did. `judge` means a guess is being checked.
export interface ThinkingEvent {
  type: "thinking";
  side: Side | "judge";
  turn: number;
}

export interface ResultEvent {
  type: "result";
  result: GameResult;
}

export type StreamEvent = StartEvent | ThinkingEvent | GameEvent | ResultEvent;

// POST /api/games
export interface StartGameRequest {
  title: string;
  reveal: boolean;
}

export type StartGameResponse = { id: string } | { error: string; message: string };
