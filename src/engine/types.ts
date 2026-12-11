import type { Message, ReasoningEffort } from "./chat";
import type { Answer } from "./rules";

export const CATEGORIES = ["animal", "creative work", "fictional character", "food", "person", "place"] as const;
export type Category = (typeof CATEGORIES)[number];
export type TargetCategory = Category | (string & {});

export interface Target {
  id: string;
  title: string;
  category: TargetCategory;
  revid?: number;
  redirects: string[];
  tier?: "easy" | "medium" | "hard";
  annualViews?: number;
}

export interface Usage {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  cost: number;
}

export const emptyUsage = (): Usage => ({ calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 });

export function addUsage(into: Usage, u: Partial<Usage>): void {
  into.calls += u.calls ?? 1;
  into.promptTokens += u.promptTokens ?? 0;
  into.completionTokens += u.completionTokens ?? 0;
  into.cachedTokens += u.cachedTokens ?? 0;
  into.cost += u.cost ?? 0;
}

export interface Command {
  command: string;
  output: string;
}

export interface QuestionEvent {
  type: "question";
  turn: number;
  question: string;
  answer: Answer;
  reason: string;
  rejectedReplies: string[];
  commands: Command[];
  cited: number[];
  citedUnseen: number[];
  guesserReasoning?: string;
  // Legacy article note from archived games created before reasoning was shown directly.
  note?: string;
}

export interface GuessEvent {
  type: "guess";
  turn: number;
  guess: string;
  correct: boolean;
  method: "alias" | "jev";
  probability?: number;
  guesserReasoning?: string;
}

export interface NudgeEvent {
  type: "nudge";
  text: string;
}

export type GameEvent = QuestionEvent | GuessEvent | NudgeEvent;

export type Side = "guesser" | "answerer";

export interface SourceGameSummary {
  id: string;
  outcome: GameResult["outcome"];
  turnsUsed: number;
  reason?: string;
}

export interface GameResult {
  id: string;
  target: Pick<Target, "id" | "title" | "category" | "revid">;
  guesser: string;
  guesserEffort?: ReasoningEffort;
  // True when an AI game used automatic guesser selection; `guesser` holds the resolved model id for D1/debug.
  guesserAuto?: boolean;
  answerer: string;
  // True when a game used automatic answerer selection; `answerer` holds the resolved model id for D1/debug.
  answererAuto?: boolean;
  revealCategory: boolean;
  maxTurns?: number;
  outcome: "won" | "lost" | "forfeit" | "error";
  forfeitBy?: Side;
  reason?: string;
  turnsUsed: number;
  events: GameEvent[];
  // `recap` (the guesser's look-back) and `coaching` (comparison against a linked human game)
  // are site-game extras; `notes` is legacy from archived games.
  usage: Record<Side | "judge", Usage> & { notes?: Usage; recap?: Usage; coaching?: Usage };
  durationMs: number;
  startedAt: string;
  // The guesser looking back on a won or lost site game (src/engine/recap.ts).
  recap?: string;
  // Strategy comparison against the linked human game (src/engine/coaching.ts).
  coaching?: string;
  // Set on an AI game launched from a finished human game, linking back to it.
  sourceGame?: SourceGameSummary;
}

// One answerer turn: the messages it added while answering `question`, its
// tool calls and their output included.
export interface AnswerTurn {
  question: string;
  messages: Message[];
}

// What each model saw and said in a site game, kept for debugging.
export interface Transcript {
  guesser: Message[];
  answerer: { system: string; turns: AnswerTurn[] };
}
