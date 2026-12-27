import type { Category, GameEvent, GameResult, GuessEvent, QuestionEvent, Side, SourceGameSummary, TargetCategory } from "../engine/types";

export type GameMode = "ai" | "human";

export interface ComparedAi {
  id: string;
  outcome?: GameResult["outcome"];
  turnsUsed?: number;
}

// What `GET /api/games/<id>/events` sends, one per SSE message. Each message's
// `id:` is its index in the game, so a reconnecting EventSource resumes with
// Last-Event-ID. The stream closes after the `result` message.

export interface StartEvent {
  type: "start";
  id: string;
  // Omitted in live human-guesser games so the secret is never leaked before game end.
  title?: string;
  category: TargetCategory;
  revealCategory: boolean;
  // Concrete model id, "human" for Me mode, or legacy "auto" on older in-flight streams.
  guesser: string;
  // Concrete model id, or legacy "auto" on older in-flight streams.
  answerer: string;
  mode?: GameMode;
  sourceGame?: SourceGameSummary;
}

// An auto side switched to another model mid-game after a failure.
export interface ModelEvent {
  type: "model";
  side: Side;
  model: string;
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

// The stream closes after this, unless `recap` or `coaching` is "pending":
// then a recap event follows and closes it.
export interface ResultEvent {
  type: "result";
  result: GameResult;
  recap?: "pending";
  coaching?: "pending";
}

// The guesser's look-back (and optional comparison coaching) after a won or
// lost game. Missing fields mean that call failed, timed out, or wasn't run.
export interface RecapEvent {
  type: "recap";
  text?: string;
  coaching?: string;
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

// The game stopped and can carry on: a model stayed unavailable through all its
// retries. `POST /api/games/<id>/resume` carries on from `turn` within an hour.
export type PauseReason = "model_unavailable";
export interface PausedEvent {
  type: "paused";
  reason: PauseReason;
  turn: number;
}

export interface ResumedEvent {
  type: "resumed";
}

export type StreamEvent = StartEvent | ModelEvent | ThinkingEvent | RetryingEvent | GameEvent | PausedEvent | ResumedEvent | ResultEvent | RecapEvent;

// POST /api/games
export type StartGameRequest =
  | {
      mode?: "ai";
      title: string;
      reveal: boolean;
    }
  | {
      mode: "human";
      category: Category;
    }
  | {
      fromGameId: string;
    };

export type StartGameResponse = { id: string } | { error: string; message: string };

// POST /api/games/<id>/turn
export interface HumanTurnRequest {
  text: string;
}

export type HumanTurnResponse =
  | { event: QuestionEvent | GuessEvent; result?: GameResult }
  | { error: string; message: string };

// POST /api/games/<id>/give-up
export type GiveUpResponse = { result: GameResult } | { error: string; message: string };

// GET /api/games/<id>: what a game's page shows. A finished game comes whole
// from the archive. Otherwise the page follows `/events`.
// For live human games, `mode: "human"` and `canPlay` say whether this browser
// holds the game's play cookie.
export type GameView =
  | { status: "finished"; result: GameResult; comparedAi?: ComparedAi }
  | { status: "live"; mode?: GameMode; canPlay?: boolean };
