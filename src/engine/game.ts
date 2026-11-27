import { MAX_TURNS, ANSWER_TEXT } from "./rules";
import { InfraError, ModelError } from "./openrouter";
import { openingMessage, remainingNote, type Guesser } from "./guesser";
import type { Answerer } from "./answerer";
import type { Judge } from "./judge";
import { emptyUsage, type GameEvent, type GameResult, type Side, type Target, type Usage } from "./types";

export interface PlayOptions {
  id: string;
  target: Pick<Target, "id" | "title" | "category" | "revid">;
  guesser: Guesser;
  answerer: Answerer;
  judge: Judge;
  guesserModel: string;
  answererModel: string;
  revealCategory: boolean;
  onEvent?: (e: GameEvent) => void;
  usage?: () => Partial<Record<Side | "judge", Usage>>;
  now?: () => number;
}

export async function play(o: PlayOptions): Promise<GameResult> {
  const now = o.now ?? Date.now;
  const started = now();
  const events: GameEvent[] = [];
  const emit = (e: GameEvent) => {
    events.push(e);
    o.onEvent?.(e);
  };
  let turn = 0;
  let input = openingMessage(o.revealCategory ? o.target.category : null);
  let outcome: GameResult["outcome"] = "lost";
  let forfeitBy: Side | undefined;
  let reason: string | undefined;
  let side: Side | "judge" = "guesser";

  try {
    while (turn < MAX_TURNS) {
      side = "guesser";
      const action = await o.guesser.next(input, emit);
      turn++;
      if (action.kind === "question") {
        side = "answerer";
        const a = await o.answerer.answer(action.text);
        emit({ type: "question", turn, question: action.text, ...a, guesserReasoning: action.reasoning });
        input = ANSWER_TEXT[a.answer] + "." + remainingNote(turn);
      } else {
        side = "judge";
        const v = await o.judge.judge(action.text);
        emit({ type: "guess", turn, guess: action.text, ...v, guesserReasoning: action.reasoning });
        if (v.correct) {
          outcome = "won";
          break;
        }
        o.answerer.noteWrongGuess(action.text);
        input = "No, that's not it." + remainingNote(turn);
      }
    }
  } catch (e) {
    if (e instanceof ModelError && side !== "judge") {
      outcome = "forfeit";
      forfeitBy = side;
    } else {
      outcome = "error";
      if (!(e instanceof InfraError)) reason = `unexpected: ${(e as Error).stack ?? e}`;
    }
    reason ??= (e as Error).message;
  }

  const u = o.usage?.() ?? {};
  return {
    id: o.id,
    target: { id: o.target.id, title: o.target.title, category: o.target.category, revid: o.target.revid },
    guesser: o.guesserModel,
    answerer: o.answererModel,
    revealCategory: o.revealCategory,
    outcome,
    ...(forfeitBy ? { forfeitBy } : {}),
    ...(reason ? { reason } : {}),
    turnsUsed: turn,
    events,
    usage: { guesser: u.guesser ?? emptyUsage(), answerer: u.answerer ?? emptyUsage(), judge: u.judge ?? emptyUsage() },
    durationMs: now() - started,
    startedAt: new Date(started).toISOString(),
  };
}
