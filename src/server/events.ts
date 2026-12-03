import type { Category, GameEvent, GameResult, GuessEvent, QuestionEvent, Side } from "../engine/types";

export type GameMode = "ai" | "human";

// What `GET /api/games/<id>/events` sends, one per SSE message. Each message's
// `id:` is its index in the game, so a reconnecting EventSource resumes with
// Last-Event-ID. The stream closes after the `result` message.

export interface StartEvent {
  type: "start";
  id: string;
  // Omitted in live human-guesser games so the secret is never leaked before game end.
  title?: string;
  category: Category;
  revealCategory: boolean;
  guesser: string;
  answerer: string;
  mode?: GameMode;
}

// Sent when a side starts working on its move; the next question, guess or
// nudge event says what it did. `judge` means a guess is being checked.
// `text` is the question being answered or the guess being checked, so
// viewers can show it before the verdict lands.
export interface ThinkingEvent {
  type: "thinking";
  side: Side | "judge";
  turn: number;
  text?: string;
}

// A short line from the article about the answer on `turn`, sent once it's
// written, after the answer. Some answers get none.
export interface NoteEvent {
  type: "note";
  turn: number;
  text: string;
}

// The stream closes after this, unless `recap` is "pending": then a recap
// event follows and closes it.
export interface ResultEvent {
  type: "result";
  result: GameResult;
  recap?: "pending";
}

// The guesser's look-back after a won or lost game. No `text` means there
// isn't one (the call failed or timed out).
export interface RecapEvent {
  type: "recap";
  text?: string;
}

// A model call failed for a passing reason (busy, down, empty reply) and will
// be tried again in `seconds`. `attempt` is how many tries have failed so far.
// The side's next move or a pause follows.
export interface RetryingEvent {
  type: "retrying";
  side: Side;
  turn: number;
  attempt: number;
  seconds: number;
}

// The game stopped and can carry on: the player's key is invalid or expired,
// or out of credit, or a model stayed unavailable through all its retries
// (free games too). `POST /api/games/<id>/resume` carries on from `turn`
// within an hour, with the key in the current cookie on a player's game.
export type PauseReason = "key_invalid" | "key_out_of_credit" | "model_unavailable";
export interface PausedEvent {
  type: "paused";
  reason: PauseReason;
  turn: number;
}

export interface ResumedEvent {
  type: "resumed";
}

export type StreamEvent = StartEvent | ThinkingEvent | RetryingEvent | GameEvent | PausedEvent | ResumedEvent | NoteEvent | ResultEvent | RecapEvent;

// POST /api/games
export type StartGameRequest =
  | {
      mode?: "ai";
      title: string;
      reveal: boolean;
      guesser?: string;
      answerer?: string;
    }
  | {
      mode: "human";
      category: Category;
      answerer?: string;
    };

export type StartGameResponse = { id: string } | { error: string; message: string };

// POST /api/games/<id>/turn
export interface HumanTurnRequest {
  kind: "question" | "guess";
  text: string;
}

export type HumanTurnResponse =
  | { event: QuestionEvent | GuessEvent; result?: GameResult }
  | { error: string; message: string };

// POST /api/games/<id>/give-up
export type GiveUpResponse = { result: GameResult } | { error: string; message: string };

// GET /api/games/<id>: what a game's page shows. A finished game comes whole
// from the archive. Otherwise the page follows `/events`; `resume` says what
// this viewer may do if it pauses: carry it on ("yes": a free game, or the
// owner's), nothing ("no": someone else's session), or only connect, since a
// viewer with no session may be the owner whose key ran out ("connect").
// For live human games, `mode: "human"` and `canPlay` say whether this browser
// holds the game's play cookie.
export type GameView =
  | { status: "finished"; result: GameResult }
  | { status: "live"; resume: "yes" | "no" | "connect"; mode?: GameMode; canPlay?: boolean };
