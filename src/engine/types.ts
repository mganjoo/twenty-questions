import type { Message, ReasoningEffort } from "./chat";
import type { Answer } from "./rules";

export const CATEGORIES = ["animal", "creative work", "fictional character", "food", "person", "place"] as const;
export type Category = (typeof CATEGORIES)[number];

export interface Target {
  id: string;
  title: string;
  category: Category;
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
  // A short line from the article for viewers, written by a separate model
  // after the answer went out (src/engine/notes.ts). Site games only.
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

export interface GameResult {
  id: string;
  target: Pick<Target, "id" | "title" | "category" | "revid">;
  guesser: string;
  guesserEffort?: ReasoningEffort;
  answerer: string;
  revealCategory: boolean;
  outcome: "won" | "lost" | "forfeit" | "error";
  forfeitBy?: Side;
  reason?: string;
  turnsUsed: number;
  events: GameEvent[];
  // `notes` (article notes) and `recap` (the guesser's look-back) are site-game extras.
  usage: Record<Side | "judge", Usage> & { notes?: Usage; recap?: Usage };
  durationMs: number;
  startedAt: string;
  // The guesser looking back on a won or lost site game (src/engine/recap.ts).
  recap?: string;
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
