import { MAX_TURNS, ANSWER_TEXT } from "./rules";
import type { ReasoningEffort } from "./chat";
import { InfraError, ModelError } from "./openrouter";
import { openingMessage, remainingNote, type Guesser, type GuesserAction } from "./guesser";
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
  guesserEffort?: ReasoningEffort;
  answererModel: string;
  revealCategory: boolean;
  maxTurns?: number;
  onEvent?: (e: GameEvent) => void;
  usage?: () => Partial<Record<Side | "judge", Usage>>;
  now?: () => number;
  // Optional win-check run on ask_question turns before the answerer (live site
  // games only; omitted by benchmarks). Returning a win emits a winning
  // GuessEvent immediately without calling answerer.answer().
  checkQuestionWin?: (question: string, events: readonly GameEvent[]) => Promise<{ guess: string; method: "alias" | "jev"; probability?: number } | null>;
  // Resumable games: an error `pauseOn` accepts (a key problem, a model that
  // stayed unavailable) ends play() by throwing instead of ending the game, and
  // `onCheckpoint` gets the loop state before each model's move, so play() can
  // carry on from it later with `from`.
  pauseOn?: (e: unknown) => boolean;
  onCheckpoint?: (s: PlayState) => void;
  from?: PlayState;
}

export interface PlayState {
  turn: number;
  // What the guesser is told next.
  input: string;
  // The guesser's move, set while the answerer or judge deals with it.
  action?: GuesserAction;
  events: GameEvent[];
  startedAt: number;
}

export type PlayStepResult =
  | { done: true; result: GameResult; state: PlayState }
  | { done: false; state: PlayState };

async function runLoop(o: PlayOptions, maxSteps: number): Promise<PlayStepResult> {
  const maxTurns = o.maxTurns ?? MAX_TURNS;
  if (!Number.isInteger(maxTurns) || maxTurns < 1) {
    throw new Error(`maxTurns must be a positive integer, got ${maxTurns}`);
  }
  const effectiveReveal = Boolean(o.revealCategory && o.target.category);
  const now = o.now ?? Date.now;
  const from = o.from ? structuredClone(o.from) : undefined;
  const started = from?.startedAt ?? now();
  const events: GameEvent[] = from?.events ?? [];
  const emit = (e: GameEvent) => {
    events.push(e);
    o.onEvent?.(e);
  };
  let turn = from?.turn ?? 0;
  let input = from?.input ?? openingMessage(effectiveReveal ? o.target.category : null, maxTurns);
  let action: GuesserAction | undefined = from?.action;
  let outcome: GameResult["outcome"] = "lost";
  let forfeitBy: Side | undefined;
  let reason: string | undefined;
  let side: Side | "judge" = "guesser";
  const snapshot = (): PlayState => structuredClone({ turn, input, action, events, startedAt: started });
  const checkpoint = () => o.onCheckpoint?.(snapshot());
  let steps = 0;

  try {
    while (action || turn < maxTurns) {
      if (steps >= maxSteps) {
        const state = snapshot();
        o.onCheckpoint?.(state);
        return { done: false, state };
      }
      if (!action) {
        side = "guesser";
        checkpoint();
        action = await o.guesser.next(input, emit);
        turn++;
        steps++;
        if (steps >= maxSteps) {
          const state = snapshot();
          o.onCheckpoint?.(state);
          return { done: false, state };
        }
      }
      checkpoint();
      if (action.kind === "question") {
        if (o.checkQuestionWin) {
          side = "judge";
          const win = await o.checkQuestionWin(action.text, events);
          if (win) {
            emit({
              type: "guess",
              turn,
              guess: win.guess,
              correct: true,
              method: win.method,
              ...(win.probability !== undefined ? { probability: win.probability } : {}),
              guesserReasoning: action.reasoning,
            });
            action = undefined;
            outcome = "won";
            break;
          }
        }
        side = "answerer";
        const a = await o.answerer.answer(action.text);
        emit({ type: "question", turn, question: action.text, ...a, guesserReasoning: action.reasoning });
        input = ANSWER_TEXT[a.answer] + "." + remainingNote(turn, maxTurns);
      } else {
        side = "judge";
        const v = await o.judge.judge(action.text);
        emit({ type: "guess", turn, guess: action.text, ...v, guesserReasoning: action.reasoning });
        if (v.correct) {
          action = undefined;
          outcome = "won";
          break;
        }
        o.answerer.noteWrongGuess(action.text);
        input = "No, that's not it." + remainingNote(turn, maxTurns);
      }
      action = undefined;
      steps++;
    }
  } catch (e) {
    if (o.pauseOn?.(e)) throw e;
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
  const result: GameResult = {
    id: o.id,
    target: { id: o.target.id, title: o.target.title, category: o.target.category, revid: o.target.revid },
    guesser: o.guesserModel,
    ...(o.guesserEffort !== undefined ? { guesserEffort: o.guesserEffort } : {}),
    answerer: o.answererModel,
    revealCategory: effectiveReveal,
    ...(maxTurns !== MAX_TURNS ? { maxTurns } : {}),
    outcome,
    ...(forfeitBy ? { forfeitBy } : {}),
    ...(reason ? { reason } : {}),
    turnsUsed: turn,
    events,
    usage: { guesser: u.guesser ?? emptyUsage(), answerer: u.answerer ?? emptyUsage(), judge: u.judge ?? emptyUsage() },
    durationMs: Math.max(0, now() - started),
    startedAt: new Date(started).toISOString(),
  };
  return { done: true, result, state: snapshot() };
}

// Advances the game by one half-turn (either one guesser move or one
// answerer/judge response) and returns either the finished result or the
// checkpoint state to resume from in a later invocation.
export async function playStep(o: PlayOptions): Promise<PlayStepResult> {
  return runLoop(o, 1);
}

export async function play(o: PlayOptions): Promise<GameResult> {
  const r = await runLoop(o, Infinity);
  if (!r.done) throw new Error("unreachable: unbounded play did not finish");
  return r.result;
}
