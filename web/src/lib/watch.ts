import { AUTO_MODEL } from "../../../src/engine/models";
import { stripCites } from "../../../src/engine/notes";
import type { ComparedAi, GameView, GiveUpResponse, HumanTurnResponse, PausedEvent, RetryingEvent, StartEvent, StartGameResponse, StreamEvent, ThinkingEvent } from "../../../src/server/events";
import type { Category, GameEvent, GameResult, GuessEvent, QuestionEvent, SourceGameSummary } from "../../../src/engine/types";
import { MAX_TURNS, type Answer } from "../../../src/engine/rules";
import { modelName } from "./clients";

// The question or guess the answerer or judge is working on, from its thinking event.
export interface Asked {
  turn: number;
  kind: "question" | "guess";
  text: string;
}

export interface WatchState {
  start: StartEvent | null;
  // Mid-game model switches from ModelEvent, overriding start models live and on reload.
  models: { guesser?: string; answerer?: string };
  events: GameEvent[];
  thinking: ThinkingEvent["side"] | null;
  asked: Asked | null;
  // The side whose model call failed and is being tried again, until it gets through.
  retrying: RetryingEvent["side"] | null;
  // Why the game stopped to wait, while it is.
  paused: PausedEvent["reason"] | null;
  result: GameResult | null;
  // The guesser's look-back is on its way, after the result.
  recapPending: boolean;
  // Strategy comparison against the linked human game is on its way, after the result.
  coachingPending: boolean;
}

export const emptyWatch = (): WatchState => ({
  start: null,
  models: {},
  events: [],
  thinking: null,
  asked: null,
  retrying: null,
  paused: null,
  result: null,
  recapPending: false,
  coachingPending: false,
});

export type WatchAction = StreamEvent | { type: "clear_pending" };

export function watchReducer(s: WatchState, e: WatchAction): WatchState {
  switch (e.type) {
    case "clear_pending":
      return { ...s, thinking: null, asked: null, retrying: null };
    case "start":
      return { ...s, start: e };
    case "model":
      return { ...s, models: { ...s.models, [e.side]: e.model } };
    case "thinking":
      return {
        ...s,
        thinking: e.side,
        retrying: null,
        asked: e.side === "guesser" ? null : e.text === undefined ? s.asked : { turn: e.turn, kind: e.side === "judge" ? "guess" : "question", text: e.text },
      };
    case "retrying":
      return { ...s, retrying: e.side };
    case "paused":
      return { ...s, thinking: null, retrying: null, paused: e.reason };
    case "resumed":
      return { ...s, paused: null };
    case "result":
      return {
        ...s,
        events: e.result.events?.length ? e.result.events : s.events,
        thinking: null,
        asked: null,
        retrying: null,
        paused: null,
        result: e.result,
        recapPending: e.recap === "pending",
        coachingPending: e.coaching === "pending",
      };
    case "recap":
      return {
        ...s,
        recapPending: false,
        coachingPending: false,
        result:
          s.result && (e.text || e.coaching)
            ? { ...s.result, ...(e.text ? { recap: e.text } : {}), ...(e.coaching ? { coaching: e.coaching } : {}) }
            : s.result,
      };
    case "nudge":
      return { ...s, retrying: null };
    default: {
      // Idempotent by turn so optimistic/POST turn responses and SSE events never duplicate a move.
      const dup = s.events.some((ev) => ev.type !== "nudge" && ev.turn === e.turn);
      return { ...s, events: dup ? s.events : [...s.events, e], thinking: null, asked: null, retrying: null };
    }
  }
}

// One exchange as the conversation shows it. `text` is null while the guesser
// is still thinking; `answer` is null while the answerer or judge is.
export interface TurnView {
  turn: number;
  kind: "question" | "guess";
  text: string | null;
  answer: Answer | "correct" | null;
  pending?: "question" | "answer";
  thinking?: string;
  // The answerer's explanation from the article (citations stripped), or a legacy archived note.
  note?: string;
  // The pending side's model call is being tried again.
  retrying?: boolean;
  // Render `text` verbatim without wrapping guesses in `Is it …?` (You mode).
  verbatim?: boolean;
}

export interface TurnViewOptions {
  // Keep turns free of answerer reasoning while the secret is concealed (live You games, in-progress Replays).
  hideNotes?: boolean;
  // Preserve player text verbatim even on guesses (You mode).
  verbatim?: boolean;
}

export function turnViews(events: GameEvent[], opts?: TurnViewOptions): TurnView[] {
  const out: TurnView[] = [];
  const verbatim = opts?.verbatim ? { verbatim: true as const } : undefined;
  for (const e of events) {
    if (e.type === "nudge") continue;
    const note =
      e.type !== "question" || opts?.hideNotes
        ? undefined
        : (e.reason ? stripCites(e.reason) : "") || e.note || undefined;
    out.push(
      e.type === "question"
        ? { turn: e.turn, kind: "question", text: e.question, answer: e.answer, thinking: e.guesserReasoning, note, ...verbatim }
        : { turn: e.turn, kind: "guess", text: e.guess, answer: e.correct ? "correct" : "no", thinking: e.guesserReasoning, ...verbatim },
    );
  }
  return out;
}

// The finished turns plus the one in progress, if the game is still going.
// In You vs AI mode, never show an AI guesser-thinking bubble while waiting for the human.
export function liveTurns(s: WatchState, over: boolean, pending?: Asked | null): TurnView[] {
  const isHuman = s.start?.mode === "human" || s.start?.guesser === "human" || s.result?.guesser === "human";
  const turns = turnViews(s.events, isHuman ? { hideNotes: !over, verbatim: true } : undefined);
  if (over) return turns;
  const inFlight = s.asked ?? (pending && !turns.some((t) => t.turn === pending.turn) ? pending : null);
  if (inFlight)
    turns.push({
      ...inFlight,
      answer: null,
      pending: s.paused ? undefined : "answer",
      ...(isHuman ? { verbatim: true } : {}),
      ...(s.retrying === "answerer" && !s.paused ? { retrying: true } : {}),
    });
  else if (!isHuman && !s.paused && turns.length < MAX_TURNS)
    turns.push({ turn: turnsShown(s.events) + 1, kind: "question", text: null, answer: null, pending: "question", ...(s.retrying === "guesser" ? { retrying: true } : {}) });
  return turns;
}

export type Cell = "used" | "hit" | "now" | "empty";

// The 20 cells in the header strip. Takes finished turns only.
export function stripCells(turns: TurnView[], over: boolean): Cell[] {
  const cells: Cell[] = Array.from({ length: MAX_TURNS }, () => "empty");
  let last = 0;
  for (const t of turns) {
    if (t.turn < 1 || t.turn > MAX_TURNS || t.answer === null) continue;
    cells[t.turn - 1] = t.answer === "correct" ? "hit" : "used";
    last = Math.max(last, t.turn);
  }
  if (!over && last < MAX_TURNS) cells[last] = "now";
  return cells;
}

export type HeadStatus = { kind: "playing"; left: number } | { kind: "won"; turns: number } | { kind: "over"; text: string };

export function headStatus(turns: TurnView[], result: GameResult | null): HeadStatus {
  const done = turns.filter((t) => t.answer !== null);
  if (result?.outcome === "won") return { kind: "won", turns: result.turnsUsed };
  if (result?.guesser === "human" && result.outcome === "forfeit" && result.reason === "gave up") {
    return { kind: "over", text: `${result.turnsUsed} asked` };
  }
  if (result) return { kind: "over", text: endLabel(result).text };
  return { kind: "playing", left: MAX_TURNS - done.reduce((n, t) => Math.max(n, t.turn), 0) };
}

export function questionsLeftLabel(left: number): string {
  return left === 1 ? "question left" : "questions left";
}

export function statusText(s: HeadStatus): string {
  if (s.kind === "playing") return `${s.left} ${questionsLeftLabel(s.left)}`;
  if (s.kind === "won") return `✓ Got it in ${s.turns}`;
  return s.text;
}

/** True when a scrollable conversation container is at (or within `threshold` px of) its bottom. */
export function isNearBottom({
  scrollTop,
  clientHeight,
  scrollHeight,
  threshold = 48,
}: {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  threshold?: number;
}): boolean {
  return scrollHeight - (scrollTop + clientHeight) <= threshold;
}

/**
 * Target scrollTop inside `.convo` when following a live game.
 * Scrolls to the bottom, but never so far that the newest turn slides above the
 * top of `.convo` (for example when a tall EndCard arrives on a short screen).
 */
export function convoFollowTop({
  scrollHeight,
  clientHeight,
  lastTurnTop,
  pad = 8,
}: {
  scrollHeight: number;
  clientHeight: number;
  lastTurnTop?: number;
  pad?: number;
}): number {
  const maxTop = Math.max(0, scrollHeight - clientHeight);
  if (lastTurnTop === undefined) return maxTop;
  return Math.max(0, Math.min(maxTop, lastTurnTop - pad));
}

// The end card's recap: its text, null while it's coming, undefined when there's none.
export function recapView(s: WatchState): string | null | undefined {
  if (s.result?.recap) return s.result.recap;
  return s.result && s.recapPending ? null : undefined;
}

// The end card's strategy comparison: its text, null while it's coming, undefined when there's none.
export function coachingView(s: WatchState): string | null | undefined {
  if (s.result?.coaching) return s.result.coaching;
  return s.result && s.coachingPending ? null : undefined;
}

export const wikiUrl = (title: string) => `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`;

export const turnsShown = (events: GameEvent[]) => events.reduce((n, e) => (e.type === "nudge" ? n : Math.max(n, e.turn)), 0);

export function endLabel(r: GameResult): { text: string; win: boolean } {
  if (r.outcome === "won") return { text: `Got it in ${r.turnsUsed}`, win: true };
  if (r.guesser === "human") {
    if (r.outcome === "lost") return { text: "Out of turns", win: false };
    if (r.outcome === "forfeit" && r.reason === "gave up") return { text: "Gave up", win: false };
    return { text: "Game over", win: false };
  }
  if (r.outcome === "lost") return { text: "Stumped", win: false };
  return { text: "Game over", win: false };
}

export function isComparableHumanResult(r: GameResult | null | undefined): boolean {
  return (
    !!r &&
    r.guesser === "human" &&
    (r.outcome === "won" || r.outcome === "lost" || (r.outcome === "forfeit" && r.reason === "gave up"))
  );
}

export function comparedAiLabel(c: ComparedAi): string {
  if (!c.outcome) return "Watch AI game →";
  if (c.outcome === "won" && c.turnsUsed !== undefined) return `AI got it in ${c.turnsUsed} →`;
  if (c.outcome === "lost") return "AI was stumped →";
  return "See AI game →";
}

export function sourceGameScoreLine(s: SourceGameSummary): string | null {
  if (s.outcome === "won") return `You got it in ${s.turnsUsed}`;
  if (s.outcome === "lost") return "You ran out of turns";
  if (s.outcome === "forfeit" && s.reason === "gave up") {
    return s.turnsUsed > 0 ? `You gave up after ${s.turnsUsed}` : "You gave up";
  }
  return null;
}

export interface WatchSide {
  /** Small uppercase role label above the primary label (omitted when models are hidden). */
  role?: string;
  /** Primary display label in the header. */
  label: string;
}

export interface WatchLabels {
  guesser: WatchSide;
  answerer: WatchSide;
  recapHeading: string;
}

/**
 * Header labels and EndCard recap heading for Watch and Replay.
 * Concrete model ids always show their real names (even when `guesserAuto`/`answererAuto` is true).
 * Legacy in-flight streams with `"auto"` keep fallback labels (You/AI or Guesser/Answerer) and never print "Auto".
 */
export function watchLabels(opts: {
  guesser?: string;
  answerer?: string;
  isHuman?: boolean;
  guesserAuto?: boolean;
  answererAuto?: boolean;
}): WatchLabels {
  const isHuman = Boolean(opts.isHuman || opts.guesser === "human");
  const guesserMasked = opts.guesser === AUTO_MODEL;
  const answererMasked = opts.answerer === AUTO_MODEL;

  if (isHuman) {
    if (answererMasked) {
      return {
        guesser: { label: "You" },
        answerer: { label: "AI" },
        recapHeading: "Guesser looks back",
      };
    }
    return {
      guesser: { role: "Guesser", label: "You" },
      answerer: { role: "Answerer", label: opts.answerer ? modelName(opts.answerer) : "\u00a0" },
      recapHeading: "Guesser looks back",
    };
  }

  if (guesserMasked && answererMasked) {
    return {
      guesser: { label: "Guesser" },
      answerer: { label: "Answerer" },
      recapHeading: "Guesser looks back",
    };
  }

  const guesserLabel = guesserMasked ? "AI" : opts.guesser ? modelName(opts.guesser) : "\u00a0";
  const answererLabel = answererMasked ? "AI" : opts.answerer ? modelName(opts.answerer) : "\u00a0";
  return {
    guesser: { role: "Guesser", label: guesserLabel },
    answerer: { role: "Answerer", label: answererLabel },
    recapHeading: guesserMasked || !opts.guesser ? "Guesser looks back" : `${modelName(opts.guesser)} looks back`,
  };
}

// A finished game, whole, as the end of a live one leaves it.
export function finishedWatch(r: GameResult): WatchState {
  const start: StartEvent = {
    type: "start",
    id: r.id,
    title: r.target.title,
    category: r.target.category,
    revealCategory: r.revealCategory,
    guesser: r.guesser,
    answerer: r.answerer,
    ...(r.guesser === "human" ? { mode: "human" as const } : {}),
    ...(r.sourceGame ? { sourceGame: r.sourceGame } : {}),
  };
  return { ...emptyWatch(), start, events: r.events, result: r };
}

// What /game/<id> shows: null when there's no such game.
export async function fetchGame(id: string): Promise<GameView | null | { message: string }> {
  try {
    const r = await fetch(`/api/games/${encodeURIComponent(id)}`);
    if (r.status === 404) return null;
    if (r.ok) return (await r.json()) as GameView;
  } catch {}
  return { message: "Couldn't load the game. Try again." };
}

export async function startGame(title: string, reveal: boolean): Promise<{ id: string } | { message: string }> {
  try {
    const r = await fetch("/api/games", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title, reveal }) });
    const body = (await r.json().catch(() => null)) as StartGameResponse | null;
    if (body && "id" in body) return body;
    return { message: body && "message" in body && body.message ? body.message : "Couldn't start. Try again." };
  } catch {
    return { message: "Couldn't start. Try again." };
  }
}

export async function startHumanGame(category: Category): Promise<{ id: string } | { message: string }> {
  try {
    const r = await fetch("/api/games", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "human", category }) });
    const body = (await r.json().catch(() => null)) as StartGameResponse | null;
    if (body && "id" in body) return body;
    return { message: body && "message" in body && body.message ? body.message : "Couldn't start. Try again." };
  } catch {
    return { message: "Couldn't start. Try again." };
  }
}

export async function startComparisonGame(fromGameId: string): Promise<{ id: string } | { message: string }> {
  try {
    const r = await fetch("/api/games", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fromGameId }),
    });
    const body = (await r.json().catch(() => null)) as StartGameResponse | null;
    if (body && "id" in body) return body;
    return { message: body && "message" in body && body.message ? body.message : "Couldn't start. Try again." };
  } catch {
    return { message: "Couldn't start. Try again." };
  }
}

export async function submitHumanTurn(
  id: string,
  text: string,
): Promise<{ event: QuestionEvent | GuessEvent; result?: GameResult } | { error: string; message: string }> {
  try {
    const r = await fetch(`/api/games/${encodeURIComponent(id)}/turn`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const body = (await r.json().catch(() => null)) as HumanTurnResponse | null;
    if (r.ok && body && "event" in body) return body;
    if (body && "error" in body) return { error: body.error, message: body.message || "Couldn't get an answer. Try again." };
    return { error: "error", message: "Couldn't get an answer. Try again." };
  } catch {
    return { error: "error", message: "Couldn't get an answer. Try again." };
  }
}

export async function giveUpGame(id: string): Promise<{ result: GameResult } | { error: string; message: string }> {
  try {
    const r = await fetch(`/api/games/${encodeURIComponent(id)}/give-up`, { method: "POST" });
    const body = (await r.json().catch(() => null)) as GiveUpResponse | null;
    if (r.ok && body && "result" in body) return body;
    if (body && "error" in body) return { error: body.error, message: body.message || "Couldn't end the game. Try again." };
    return { error: "error", message: "Couldn't end the game. Try again." };
  } catch {
    return { error: "error", message: "Couldn't end the game. Try again." };
  }
}

// Calls back with each event; closes itself after the last one (the result,
// or the recap that follows it), since EventSource would otherwise reconnect forever.
// What watchGame needs from the browser, injectable for tests.
export interface WatchDeps {
  open: (url: string) => EventSource;
  fetchGame: typeof fetchGame;
  setTimeout: (f: () => void, ms: number) => unknown;
  clearTimeout: (t: unknown) => void;
  // Calls `f` when the tab comes back into view or the network comes back; returns an unsubscribe.
  onWake: (f: () => void) => () => void;
}

const browserDeps = (): WatchDeps => ({
  open: (url) => new EventSource(url),
  fetchGame,
  setTimeout: (f, ms) => setTimeout(f, ms),
  clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  onWake: (f) => {
    const vis = () => {
      if (document.visibilityState === "visible") f();
    };
    document.addEventListener("visibilitychange", vis);
    addEventListener("online", f);
    return () => {
      document.removeEventListener("visibilitychange", vis);
      removeEventListener("online", f);
    };
  },
});

// Reconnect delays after the stream closes on a game that's still live: doubling from 1s, capped at 30s.
export const RECONNECT_MIN_MS = 1_000;
export const RECONNECT_MAX_MS = 30_000;

// Follows a game's stream. A dropped stream isn't the end of the game: the
// server decides. Finished there, the result comes through `on`; gone (404),
// `onGone` fires; still live, the stream reopens with backoff, or at once when
// the tab or network wakes. A reopened stream replays from the start, which
// the reducer takes without duplicating turns.
export function watchGame(id: string, on: (e: StreamEvent) => void, onGone: () => void, deps: WatchDeps = browserDeps()): () => void {
  let src: EventSource | null = null;
  let stopped = false;
  let checking = false;
  let timer: unknown = null;
  let delay = RECONNECT_MIN_MS;

  const connect = () => {
    timer = null;
    if (stopped) return;
    const es = deps.open(`/api/games/${id}/events`);
    src = es;
    es.onopen = () => {
      delay = RECONNECT_MIN_MS;
    };
    es.onmessage = (m) => {
      const e = JSON.parse(m.data) as StreamEvent;
      on(e);
      if ((e.type === "result" && !e.recap && !e.coaching) || e.type === "recap") stop();
    };
    es.onerror = () => {
      if (es.readyState === 2 /* CLOSED */ && src === es) void lost();
    };
  };

  const retryLater = () => {
    if (stopped || timer !== null) return;
    timer = deps.setTimeout(connect, delay);
    delay = Math.min(delay * 2, RECONNECT_MAX_MS);
  };

  const lost = async () => {
    src = null;
    if (stopped || checking) return;
    checking = true;
    const view = await deps.fetchGame(id);
    checking = false;
    if (stopped) return;
    if (view === null) {
      stop();
      onGone();
    } else if (!("message" in view) && view.status === "finished") {
      stop();
      on({ type: "result", result: view.result });
    } else retryLater();
  };

  const wake = () => {
    if (stopped || timer === null) return;
    deps.clearTimeout(timer);
    connect();
  };
  const unwake = deps.onWake(wake);

  function stop() {
    stopped = true;
    src?.close();
    src = null;
    if (timer !== null) deps.clearTimeout(timer);
    timer = null;
    unwake();
  }

  connect();
  return stop;
}

// Carries on a paused game after a model outage. The stream then says
// `resumed`, or `paused` again if the model is still down.
export async function resumeGame(id: string): Promise<{ ok: true } | { message: string }> {
  try {
    const r = await fetch(`/api/games/${id}/resume`, { method: "POST" });
    if (r.ok || r.status === 409) return { ok: true };
    const body = (await r.json().catch(() => null)) as { message?: string } | null;
    return { message: body?.message || "Couldn't carry on. Try again." };
  } catch {
    return { message: "Couldn't carry on. Try again." };
  }
}

// Flags a wrong answer or note on `turn`, or the whole game when it's null.
export async function sendReport(gameId: string, turn: number | null, text: string): Promise<{ ok: true } | { message: string }> {
  try {
    const r = await fetch("/api/feedback", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ gameId, turn, text }) });
    if (r.ok) return { ok: true };
    const body = (await r.json().catch(() => null)) as { message?: string } | null;
    return { message: body?.message || "Couldn't send. Try again." };
  } catch {
    return { message: "Couldn't send. Try again." };
  }
}
