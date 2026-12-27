import { type AnswererSnapshot, LlmAnswerer, MAX_BASH_ROUNDS, answererSystem } from "../engine/answerer";
import { type PlayState, playStep } from "../engine/game";
import { type GuesserSnapshot, LlmGuesser, handoffBrief } from "../engine/guesser";
import type { JevClient } from "../engine/jev";
import { JevJudge, evaluateHumanTurn } from "../engine/judge";
import { type ChatClient, type ChatRequest, InfraError, type Message, type RetryInfo, SubrequestBudgetError, UnavailableError } from "../engine/chat";
import { AUTO_MODEL, answererEffortFor } from "../engine/models";
import { wantsCoaching, writeCoaching } from "../engine/coaching";
import { wantsRecap, writeRecap } from "../engine/recap";
import { MAX_TURNS } from "../engine/rules";
import { firstParagraph } from "../engine/wiki";
import { type GameEvent, type GameResult, type GuessEvent, type QuestionEvent, type Side, type SourceGameSummary, type TargetCategory, type Transcript, type Usage, addUsage, emptyUsage } from "../engine/types";
import type { GameMode, PauseReason, StreamEvent } from "./events";
import { FAILOVER_PATIENCE_MS, Failover, FailoverExhaustedError, type FailoverKind } from "./failover";
import type { ReportSource } from "./feedback";
import { debugTranscript, type DebugGame, type DebugResult } from "./archive";

type Awaitable<T> = T | Promise<T>;

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export const randomPlayToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

export async function hashPlayToken(token: string): Promise<string> {
  return b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export interface GameConfig {
  id: string;
  title: string;
  revid: number;
  category: TargetCategory;
  redirects: string[];
  article: string;
  revealCategory: boolean;
  guesser: string;
  answerer: string;
  // True when an AI game resolved its guesser automatically; `guesser` holds the pinned concrete model.
  guesserAuto?: boolean;
  // True when a game resolved its answerer automatically; `answerer` holds the pinned concrete model.
  answererAuto?: boolean;
  // "human" when a human player is guessing turn-by-turn; omitted or "ai" for AI vs AI.
  mode?: GameMode;
  // Server-only distinguishing themes for human-guesser judging; never sent live.
  themes?: string[];
  // SHA-256 hash of the per-game `tq_human` cookie token, for human games.
  playTokenHash?: string;
  // Set on an AI game launched from a finished human game, linking back to it.
  sourceGame?: SourceGameSummary;
  // Server-only events from the linked human game, for post-game coaching; never emitted or archived.
  sourceEvents?: GameEvent[];
}

export interface Budget {
  budgetLeft(): Awaitable<boolean>;
  addCost(dollars: number, model?: string): Awaitable<void>;
  releaseGame?(gameId: string): Awaitable<void>;
  // Circuit breaker (free games): whether a model can be fallen back to, and
  // marking one whose key or provider failed so other games skip it for a while.
  modelUsable?(model: string): Awaitable<boolean>;
  markModelUnavailable?(model: string, reason: "key" | "outage"): Awaitable<void>;
}

export interface RunDeps {
  chat: ChatClient;
  jev: JevClient;
  // Set for free games: every call is charged to the daily budget, and the game stops when it runs out.
  budget?: Budget;
  callsPerSide: number;
  timeoutMs?: number;
  // Have the guesser look back on a won or lost game, after the result. Billed like the rest.
  recap?: boolean;
  recapTimeoutMs?: number;
  coachingTimeoutMs?: number;
  // Free games: each role's preference list, for handing a turn to another model
  // when one fails mid-game. Only used for roles the server picked (auto).
  fallback?: { guesser: readonly string[]; answerer: readonly string[] };
}

// Where finished games are kept (D1 in production). Saving is best-effort.
export interface Archive {
  save(config: GameConfig, result: GameResult, transcript?: Transcript): Promise<void>;
}

export interface RunnerStore {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  list<T>(prefix: string): Promise<Map<string, T>>;
  delete?(key: string): Promise<void>;
}

// pending → running ↔ stepping → done, or running → paused (a model stayed
// unavailable) → resuming (a viewer asked to carry on) → running.
// Human-guesser games stay in `human` until won, out of turns, or given up.
// Public status surfaces internal alarm yields ("stepping") as "running".
export type RunnerStatus = "pending" | "running" | "paused" | "resuming" | "human" | "done";
type Status = RunnerStatus;
type StoredStatus = RunnerStatus | "stepping";

// Everything needed to carry on a live AI game across alarm steps or pauses.
interface Checkpoint {
  play: PlayState;
  guesser: GuesserSnapshot;
  answerer: AnswererSnapshot;
  judge: Usage;
  // Cumulative MeteredClient call counts across steps/pauses (including failed calls).
  guesserCalls?: number;
  answererCalls?: number;
  // Set once a role has handed over to another model mid-game.
  guesserModel?: string;
  answererModel?: string;
  // Earlier guessers' messages, for the transcript.
  guesserPrior?: Message[];
}

// GameResult stored without `events` (rehydrated from `play.events`) to avoid duplicating move history.
type StoredFinalResult = Omit<GameResult, "events">;

// Persisted between consecutive Durable Object alarm steps of a running AI game.
interface StepState extends Checkpoint {
  // Start of the current continuous run (reset on manual resume) so
  // GAME_TIMEOUT_MS is enforced cumulatively across alarm steps.
  runStartedAt: number;
  // Set when play finished and needs a final alarm for recap/coaching/archive.
  finalResult?: StoredFinalResult;
  // Consecutive step-level fetch-budget yields at the same checkpoint.
  budgetRetries?: number;
  // Carried from a manual resume until a full turn completes so a stuck pause keeps its original hour.
  resumedFrom?: { at: number; events: number };
}

// Everything needed to carry on a paused game.
interface Paused extends Checkpoint {
  at: number;
  problem: PauseReason;
}

// Persisted across turns of an interactive human-guesser game.
interface HumanState {
  turn: number;
  startedAt: number;
  answerer?: AnswererSnapshot;
  // Set once the answerer has handed over to another model mid-game.
  answererModel?: string;
  judge: Usage;
  events: GameEvent[];
}

export interface HumanTurnInput {
  text: string;
  playToken?: string;
}

export type TurnErrorCode =
  | "not_found"
  | "not_human"
  | "forbidden"
  | "finished"
  | "busy"
  | "budget"
  | "unavailable"
  | "error";

export type TurnResult =
  | { ok: true; event: QuestionEvent | GuessEvent; result?: GameResult }
  | { ok: false; code: TurnErrorCode; message: string };

export type GiveUpResult =
  | { ok: true; result: GameResult }
  | { ok: false; code: "not_found" | "not_human" | "forbidden" | "finished" | "busy"; message: string };

export const PAUSE_MS = 60 * 60_000;
export const HUMAN_MAX_MS = 24 * 60 * 60_000;
const GAME_TIMEOUT_MS = 12 * 60_000;
const TURN_TIMEOUT_MS = 90_000;
const HEARTBEAT_MS = 15_000;
const eventKey = (seq: number) => `e:${String(seq).padStart(5, "0")}`;

// Strip answerer reasoning and bash tool output (which quote /article.md) from
// live human-game events so the secret can never leak via SSE or turn responses.
function sanitizeLiveQuestion(e: QuestionEvent): QuestionEvent {
  return {
    type: "question",
    turn: e.turn,
    question: e.question,
    answer: e.answer,
    reason: "",
    rejectedReplies: [],
    commands: [],
    cited: [],
    citedUnseen: [],
  };
}

type CallSide = Side | "recap" | "coaching";
interface CallHooks {
  retrying?: (side: CallSide, r: RetryInfo) => void;
  // A call that had to be retried got through.
  recovered?: (side: CallSide) => void;
  gaveUp?: (side: CallSide, model: string, e: UnavailableError) => void;
}

class MeteredClient implements ChatClient {
  private patienceMs?: number;

  constructor(
    private readonly inner: ChatClient,
    private readonly side: CallSide,
    private readonly cap: number,
    private readonly budget?: Budget,
    private calls = 0,
    private readonly hooks: CallHooks = {},
    private readonly enforceBudget = true,
  ) {}

  get callCount(): number {
    return this.calls;
  }

  async withPatience<T>(patienceMs: number | undefined, fn: () => Promise<T>): Promise<T> {
    const prev = this.patienceMs;
    this.patienceMs = patienceMs;
    try {
      return await fn();
    } finally {
      this.patienceMs = prev;
    }
  }

  async chat(req: ChatRequest, signal?: AbortSignal) {
    if (++this.calls > this.cap) throw new InfraError(`${this.side} went over ${this.cap} calls`);
    if (this.budget && this.enforceBudget && !(await this.budget.budgetLeft())) {
      throw new InfraError("free games are out of budget for today");
    }
    let retried = false;
    const onRetry = (r: RetryInfo) => {
      retried = true;
      this.hooks.retrying?.(this.side, r);
    };
    // Live site games opt out of slower flex tiers unless a call overrides `tier`.
    const callReq: ChatRequest = {
      ...req,
      ...(req.tier === undefined ? { tier: "standard" } : {}),
      ...(this.patienceMs !== undefined && req.patienceMs === undefined ? { patienceMs: this.patienceMs } : {}),
    };
    try {
      const res = await this.inner.chat(callReq, signal, onRetry);
      if (retried) this.hooks.recovered?.(this.side);
      if (this.budget) await this.budget.addCost(res.usage.cost, req.model);
      return res;
    } catch (e) {
      if (e instanceof UnavailableError) this.hooks.gaveUp?.(this.side, req.model, e);
      throw e;
    }
  }
}

const meteredJev = (jev: JevClient, budget?: Budget): JevClient => ({
  async decide(state, questions, opts) {
    const res = await jev.decide(state, questions, opts);
    if (budget) await budget.addCost(res.usage.cost);
    return res;
  },
});

// Why a game stops to wait instead of ending, if it does: a model stayed
// unavailable through its retries, or the run hit the game timeout.
function pauseReason(e: unknown, timedOut = false): PauseReason | null {
  if (e instanceof UnavailableError || timedOut) return "model_unavailable";
  return null;
}

const isMove = (e: StreamEvent): e is Extract<GameEvent, { turn: number }> => e.type === "question" || e.type === "guess";
type Recapper = (r: GameResult) => Promise<{ text: string | null; usage?: Usage }>;
type Coacher = (r: GameResult) => Promise<{ text: string | null; usage?: Usage }>;
// The stream ends after the result, or after the recap when recap or coaching is coming.
const isEnd = (e: StreamEvent | undefined) => (e?.type === "result" && !e.recap && !e.coaching) || e?.type === "recap";

// A saved checkpoint's transcript, as of its last checkpoint.
function savedTranscript(config: GameConfig, p: Pick<Checkpoint, "guesser" | "answerer" | "guesserPrior">): Transcript {
  return {
    guesser: [...(p.guesserPrior ?? []), ...p.guesser.messages],
    answerer: {
      system: answererSystem(config, config.article.split("\n").length),
      turns: p.answerer.turns ?? [],
    },
  };
}

const checkpointProgress = (c: Checkpoint) => c.play.events.length * 2 + (c.play.action ? 1 : 0);

// Picks the checkpoint further along in the game, preferring `a` on ties.
function fresherCheckpoint(a?: Checkpoint, b?: Checkpoint): Checkpoint | undefined {
  if (!a) return b;
  if (!b) return a;
  return checkpointProgress(b) > checkpointProgress(a) ? b : a;
}

function stripStepFields(s: StepState): Checkpoint {
  const { runStartedAt: _r, finalResult: _f, budgetRetries: _b, resumedFrom: _rf, ...cp } = s;
  return cp;
}

function rehydrateFinalResult(s: StepState & { finalResult: StoredFinalResult }): GameResult {
  return { ...s.finalResult, events: s.play.events };
}

const MAX_BUDGET_RETRIES = 2;
const BUDGET_RETRY_DELAY_MS = 1_000;

export class GameRun {
  private events: StreamEvent[] = [];
  private loaded: Promise<void> | null = null;
  private writes: Promise<void>[] = [];
  private subs = new Set<(seq: number | null, e: StreamEvent) => void>();
  private running = false;
  private turnInFlight = false;
  private activeSession: {
    transcript: () => Transcript;
    usage: () => GameResult["usage"];
    currentModels: () => { guesser: string; answerer: string };
    startedAt: number;
  } | null = null;

  constructor(
    private readonly store: RunnerStore,
    private readonly archive?: Archive,
    private readonly appVersion = "dev",
  ) {}

  async init(config: GameConfig, now = Date.now): Promise<number | undefined> {
    if (await this.store.get("config")) throw new Error(`game ${config.id} already exists`);
    const t = now();
    await this.store.put("config", config);
    await this.store.put("startedAt", t);
    if (config.mode === "human") {
      await this.store.put("status", "human" satisfies Status);
      await this.store.put("human", { turn: 0, startedAt: t, judge: emptyUsage(), events: [] } satisfies HumanState);
      this.emit({
        type: "start",
        id: config.id,
        category: config.category,
        revealCategory: config.revealCategory,
        guesser: config.guesser,
        answerer: config.answerer,
        mode: "human",
      });
      await this.flushWrites();
      console.log("game started", { game: config.id, mode: "human", category: config.category, guesser: config.guesser, answerer: config.answerer });
      return t + HUMAN_MAX_MS;
    }
    await this.store.put("status", "pending" satisfies Status);
    console.log("game started", { game: config.id, mode: "ai", category: config.category, guesser: config.guesser, answerer: config.answerer });
  }

  private load(): Promise<void> {
    this.loaded ??= this.store.list<StreamEvent>("e:").then((m) => {
      this.events = [...m.values()];
    });
    return this.loaded;
  }

  private async flushWrites() {
    const pending = this.writes;
    this.writes = [];
    if (pending.length) await Promise.all(pending);
  }

  private emit(e: StreamEvent) {
    const seq = this.events.length;
    this.events.push(e);
    this.writes.push(this.store.put(eventKey(seq), e));
    for (const s of this.subs) s(seq, e);
  }

  // Live-only event (e.g. human-turn thinking/retrying): broadcast to active
  // SSE subscribers without persisting or advancing Last-Event-ID.
  private broadcast(e: StreamEvent) {
    for (const s of this.subs) s(null, e);
  }

  // The latest model the stream announced for `side`, or undefined for legacy
  // streams whose `start` event said `"auto"` with no `model` event since.
  private announcedModel(side: Side): string | undefined {
    for (let i = this.events.length - 1; i >= 0; i--) {
      const e = this.events[i]!;
      if (e.type === "model" && e.side === side) return e.model;
      if (e.type === "start") return e[side] === AUTO_MODEL ? undefined : e[side];
    }
    return undefined;
  }

  private reconcileAnnouncedModel(side: Side, actual: string) {
    const announced = this.announcedModel(side);
    if (announced && announced !== actual) {
      this.emit({ type: "model", side, model: actual });
    }
  }

  private async verifyPlayToken(config: GameConfig, playToken?: string): Promise<boolean> {
    if (!config.playTokenHash || !playToken) return false;
    return timingSafeEqual(await hashPlayToken(playToken), config.playTokenHash);
  }

  private async finish(
    config: GameConfig,
    result: GameResult,
    post?: { recap?: Recapper; coaching?: Coacher },
    transcript?: Transcript,
  ) {
    // The full reason goes to the Worker log; the public one may be cut short.
    const expectedHumanForfeit =
      result.guesser === "human" && result.outcome === "forfeit" && (result.reason === "gave up" || result.reason === "abandoned");
    if ((result.outcome === "error" || result.outcome === "forfeit") && !expectedHumanForfeit)
      console.error("game ended", { game: config.id, outcome: result.outcome, forfeitBy: result.forfeitBy, turn: result.turnsUsed, guesser: config.guesser, answerer: config.answerer, reason: result.reason });
    result = this.redact(config, result);
    const recapping = !!post?.recap && wantsRecap(result);
    const coaching = !!post?.coaching && wantsCoaching(result, config.sourceEvents);
    this.emit({
      type: "result",
      result,
      ...(recapping ? { recap: "pending" as const } : {}),
      ...(coaching ? { coaching: "pending" as const } : {}),
    });
    await this.flushWrites();
    await this.store.put("status", "done" satisfies Status);
    if (recapping || coaching) {
      const [recapOut, coachingOut] = await Promise.all([
        recapping ? post!.recap!(result) : Promise.resolve(null),
        coaching ? post!.coaching!(result) : Promise.resolve(null),
      ]);
      const usage = {
        ...result.usage,
        ...(recapOut?.usage ? { recap: recapOut.usage } : {}),
        ...(coachingOut?.usage ? { coaching: coachingOut.usage } : {}),
      };
      result = {
        ...result,
        ...(recapOut?.text ? { recap: recapOut.text } : {}),
        ...(coachingOut?.text ? { coaching: coachingOut.text } : {}),
        usage,
      };
      this.emit({
        type: "recap",
        ...(recapOut?.text ? { text: recapOut.text } : {}),
        ...(coachingOut?.text ? { coaching: coachingOut.text } : {}),
      });
      await this.flushWrites();
      await this.store.put("result", result);
    }
    // After the result is out, so a failed save never changes what the viewer sees.
    try {
      await this.archive?.save(config, result, transcript);
    } catch (e) {
      console.error("couldn't save game", config.id, (e as Error).message);
    }
    await this.clearCheckpoints();
  }

  private async clearCheckpoints() {
    for (const k of ["step", "paused"]) {
      try {
        if (this.store.delete) await this.store.delete(k);
        else await this.store.put(k, undefined);
      } catch {}
    }
  }

  // Advances an AI game by one step (one guesser move, one answerer/judge
  // response, or the final recap/coaching/archive pass). Called from the
  // Durable Object's alarm so each invocation gets a fresh subrequest budget.
  // Returns when to be called again (`now()` for the next step, `at + PAUSE_MS`
  // when paused, or `undefined` when done). If a previous attempt died midway
  // (status left as "running"), ends the game as an error.
  async run(depsFor: (config: GameConfig) => RunDeps, now = Date.now): Promise<number | undefined> {
    if (this.running) return;
    this.running = true;
    let release: (() => Awaitable<void>) | undefined;
    let shouldRelease = false;
    const tryBindRelease = (config: GameConfig) => {
      if (release) return;
      try {
        const d = depsFor(config);
        release = d.budget?.releaseGame ? () => d.budget!.releaseGame!(config.id) : undefined;
      } catch {}
    };
    const closePendingRecap = async () => {
      const last = this.events.at(-1);
      if (last?.type === "result" && (last.recap === "pending" || last.coaching === "pending")) {
        this.emit({ type: "recap" });
        await this.flushWrites();
      }
    };
    const pauseGame = async (
      config: GameConfig,
      saved: Checkpoint,
      reason: PauseReason,
      errorMsg: string,
      resumedFrom?: { at: number; events: number },
    ) => {
      // A resume that got nowhere keeps the first pause's clock, so the hour can't be stretched.
      const stuck = Boolean(resumedFrom && saved.play.events.length === resumedFrom.events);
      const p: Paused = { ...saved, at: stuck ? resumedFrom!.at : now(), problem: reason };
      const turn = p.play.turn + (p.play.action ? 0 : 1);
      console.error("game paused", { game: config.id, reason, turn, guesser: config.guesser, answerer: config.answerer, error: errorMsg });
      this.emit({ type: "paused", reason, turn });
      await this.flushWrites();
      await this.store.put("paused", p);
      await this.store.put("status", "paused" satisfies StoredStatus);
      shouldRelease = true;
      return p.at + PAUSE_MS;
    };

    try {
      const config = await this.store.get<GameConfig>("config");
      const status = await this.store.get<StoredStatus>("status");
      await this.load();
      if (!config || status === "human" || config.mode === "human") return;

      const step = await this.store.get<StepState>("step");
      const paused = await this.store.get<Paused>("paused");

      if (status === "done") {
        // Recover a game whose isolate died during recap after writing "done" but before archiving & clearing `step`.
        if (step?.finalResult) {
          tryBindRelease(config);
          await closePendingRecap();
          try {
            await this.archive?.save(config, rehydrateFinalResult(step as StepState & { finalResult: StoredFinalResult }), savedTranscript(config, step));
          } catch (e) {
            console.error("couldn't save game", config.id, (e as Error).message);
          }
          await this.clearCheckpoints();
          shouldRelease = true;
        }
        return;
      }

      if (status === "running") {
        // Previous isolate died mid-step; best-effort release of the concurrency slot.
        tryBindRelease(config);
        shouldRelease = true;
        if (step?.finalResult) {
          const finalResult = rehydrateFinalResult(step as StepState & { finalResult: StoredFinalResult });
          // Play had already finished before the crash; preserve the won/lost result.
          if (this.events.some((e) => e.type === "result")) {
            await this.store.put("status", "done" satisfies StoredStatus);
            await closePendingRecap();
            try {
              await this.archive?.save(config, finalResult, savedTranscript(config, step));
            } catch (e) {
              console.error("couldn't save game", config.id, (e as Error).message);
            }
            await this.clearCheckpoints();
          } else {
            await this.finish(config, finalResult, undefined, savedTranscript(config, step));
          }
          return;
        }
        const lastSaved = fresherCheckpoint(paused, step);
        await this.finish(
          config,
          this.abandoned(config, "interrupted", lastSaved, now),
          undefined,
          lastSaved ? savedTranscript(config, lastSaved) : undefined,
        );
        return;
      }

      if (status === "paused") {
        if (!paused) {
          tryBindRelease(config);
          shouldRelease = true;
          await this.finish(config, this.abandoned(config, "interrupted", undefined, now));
          return;
        }
        if (now() - paused.at < PAUSE_MS) return paused.at + PAUSE_MS;
        await this.finish(config, this.abandoned(config, "paused too long", paused, now), undefined, savedTranscript(config, paused));
        return;
      }

      if ((status === "stepping" && !step) || (status === "resuming" && !paused)) {
        tryBindRelease(config);
        shouldRelease = true;
        await this.finish(config, this.abandoned(config, "interrupted", undefined, now));
        return;
      }

      // Dedicated finalization alarm so recap/coaching/archive get a fresh subrequest budget.
      if (status === "stepping" && step?.finalResult) {
        const finalResult = rehydrateFinalResult(step as StepState & { finalResult: StoredFinalResult });
        let deps: RunDeps | undefined;
        try {
          deps = depsFor(config);
        } catch (e) {
          console.error("finalization deps failed", { game: config.id, error: (e as Error).message });
        }
        release = deps?.budget?.releaseGame ? () => deps!.budget!.releaseGame!(config.id) : undefined;
        await this.store.put("status", "running" satisfies StoredStatus);
        const guesserModel = step.guesserModel ?? config.guesser;
        const answererModel = step.answererModel ?? config.answerer;
        this.activeSession = {
          transcript: () => savedTranscript(config, step),
          usage: () => structuredClone({ guesser: step.guesser.usage, answerer: step.answerer.usage, judge: step.judge }),
          currentModels: () => ({ guesser: guesserModel, answerer: answererModel }),
          startedAt: step.play.startedAt,
        };
        const post = deps ? this.postHandlers(config, deps, guesserModel) : undefined;
        await this.finish(config, finalResult, post, savedTranscript(config, step));
        shouldRelease = true;
        return;
      }

      const resumeFrom: Checkpoint | undefined = status === "stepping" ? step : status === "resuming" ? paused : undefined;
      const resumedFrom =
        status === "resuming" && paused
          ? { at: paused.at, events: paused.play.events.length }
          : status === "stepping"
            ? step?.resumedFrom
            : undefined;
      let deps: RunDeps;
      try {
        deps = depsFor(config);
      } catch (e) {
        await this.finish(
          config,
          this.abandoned(config, (e as Error).message, resumeFrom, now),
          undefined,
          resumeFrom ? savedTranscript(config, resumeFrom) : undefined,
        );
        return;
      }
      release = deps.budget?.releaseGame ? () => deps.budget!.releaseGame!(config.id) : undefined;

      const runStartedAt = status === "stepping" ? step!.runStartedAt : now();
      const timeoutMs = deps.timeoutMs ?? GAME_TIMEOUT_MS;
      const remainingMs = timeoutMs - (now() - runStartedAt);

      if (status === "stepping" && remainingMs <= 0) {
        return await pauseGame(config, stripStepFields(step!), "model_unavailable", "game timeout", resumedFrom);
      }

      await this.store.put("status", "running" satisfies StoredStatus);
      if (status === "resuming") this.emit({ type: "resumed" });
      const storedStartedAt = await this.store.get<number>("startedAt");
      const session = this.session(config, deps, resumeFrom, Math.max(1, remainingMs), now);
      this.activeSession = {
        transcript: session.transcript,
        usage: session.usage,
        currentModels: session.currentModels,
        startedAt: resumeFrom?.play.startedAt ?? storedStartedAt ?? now(),
      };

      let out: Awaited<ReturnType<typeof session.step>>;
      try {
        out = await session.step();
      } catch (e) {
        if (e instanceof SubrequestBudgetError) {
          const saved = session.saved();
          const prevRetries = status === "stepping" ? (step?.budgetRetries ?? 0) : 0;
          if (saved && prevRetries < MAX_BUDGET_RETRIES) {
            const nextStep: StepState = {
              ...saved,
              runStartedAt,
              budgetRetries: prevRetries + 1,
              ...(resumedFrom ? { resumedFrom } : {}),
            };
            console.error("step fetch budget reached, yielding to next alarm", {
              game: config.id,
              turn: saved.play.turn + (saved.play.action ? 0 : 1),
              retry: prevRetries + 1,
            });
            await this.flushWrites();
            await this.store.put("step", nextStep);
            await this.store.put("status", "stepping" satisfies StoredStatus);
            return now() + BUDGET_RETRY_DELAY_MS;
          }
          if (saved) return await pauseGame(config, saved, "model_unavailable", e.message, resumedFrom);
        }
        const reason = pauseReason(e, session.timedOut());
        if (!reason) {
          await this.finish(config, this.abandoned(config, `unexpected: ${(e as Error).stack ?? e}`, session.saved(), now), undefined, session.transcript());
          shouldRelease = true;
          return;
        }
        return await pauseGame(config, session.saved()!, reason, (e as Error).message, resumedFrom);
      }

      // Persistence is outside the step try/catch so a storage blip after a completed
      // turn or win is never misclassified as a game error or pause.
      if (!out.done) {
        const nextResumedFrom = resumedFrom && out.state.events.length === resumedFrom.events ? resumedFrom : undefined;
        const nextStep: StepState = {
          ...session.snapshot(out.state),
          runStartedAt,
          ...(nextResumedFrom ? { resumedFrom: nextResumedFrom } : {}),
        };
        await this.flushWrites();
        await this.store.put("step", nextStep);
        await this.store.put("status", "stepping" satisfies StoredStatus);
        return now();
      }

      const result: GameResult = {
        ...out.result,
        ...(config.guesserAuto ? { guesserAuto: true } : {}),
        ...(config.answererAuto ? { answererAuto: true } : {}),
        ...(config.sourceGame ? { sourceGame: config.sourceGame } : {}),
      };
      const needsPost = Boolean(deps.recap && (wantsRecap(result) || wantsCoaching(result, config.sourceEvents)));
      if (needsPost) {
        const { events: _events, ...finalWithoutEvents } = result;
        const nextStep: StepState = {
          ...session.snapshot(out.state),
          runStartedAt,
          finalResult: finalWithoutEvents,
        };
        try {
          await this.flushWrites();
          await this.store.put("step", nextStep);
          await this.store.put("status", "stepping" satisfies StoredStatus);
          return now();
        } catch (e) {
          // If persisting the finalization checkpoint fails, finish inline so the completed game is never lost.
          console.error("couldn't persist final step, finishing inline", { game: config.id, error: (e as Error).message });
          await this.finish(config, result, this.postHandlers(config, deps, result.guesser), session.transcript());
          shouldRelease = true;
          return;
        }
      }
      await this.finish(config, result, undefined, session.transcript());
      shouldRelease = true;
    } finally {
      this.activeSession = null;
      if (shouldRelease) {
        try {
          await release?.();
        } catch (e) {
          console.error("couldn't release free game slot", (e as Error).name);
        }
      }
      this.running = false;
    }
  }

  // Upstream error text (account details, provider bodies, stack traces) stays out
  // of the public result and D1: only the first clause is kept.
  private redact(_config: GameConfig, r: GameResult): GameResult {
    if (!r.reason) return r;
    return { ...r, reason: r.reason.split(/[:(\n]/)[0]!.trim().slice(0, 80) };
  }

  // Asks a paused game to carry on. Anyone with its page can retry it.
  async resume(now = Date.now): Promise<"ok" | "not_paused" | "expired"> {
    if ((await this.store.get<Status>("status")) !== "paused") return "not_paused";
    const config = (await this.store.get<GameConfig>("config"))!;
    const paused = (await this.store.get<Paused>("paused"))!;
    if (now() - paused.at >= PAUSE_MS) {
      await this.load();
      await this.finish(config, this.abandoned(config, "paused too long", paused), undefined, savedTranscript(config, paused));
      return "expired";
    }
    await this.store.put("status", "resuming" satisfies Status);
    return "ok";
  }

  private postHandlers(config: GameConfig, deps: RunDeps, guesserModel: string): { recap?: Recapper; coaching?: Coacher } {
    const enforceBudget = !(config.guesserAuto || config.answererAuto);
    const turn = () => this.events.filter(isMove).length + 1;
    const hooks: CallHooks = {
      gaveUp: (side, model, e) => console.error("model call gave up", { game: config.id, side, turn: turn(), model, attempts: e.attempts }),
    };
    const metered = (side: "recap" | "coaching") =>
      new MeteredClient(deps.chat, side, deps.callsPerSide, deps.budget, 0, hooks, enforceBudget);
    const recap: Recapper | undefined = deps.recap
      ? (r) => writeRecap(metered("recap"), guesserModel, r, undefined, deps.recapTimeoutMs)
      : undefined;
    const coaching: Coacher | undefined =
      deps.recap && config.sourceGame && config.sourceEvents
        ? (r) =>
            writeCoaching(
              metered("coaching"),
              guesserModel,
              {
                target: { id: config.title, title: config.title, category: config.category, revid: config.revid },
                outcome: config.sourceGame!.outcome,
                turnsUsed: config.sourceGame!.turnsUsed,
                ...(config.sourceGame!.reason ? { reason: config.sourceGame!.reason } : {}),
                events: config.sourceEvents!,
              },
              r,
              undefined,
              deps.coachingTimeoutMs,
            )
        : undefined;
    return { recap, coaching };
  }

  private session(config: GameConfig, deps: RunDeps, from?: Checkpoint, remainingMs = deps.timeoutMs ?? GAME_TIMEOUT_MS, now = Date.now) {
    const signal = AbortSignal.timeout(remainingMs);
    const article = config.article;
    const summary = firstParagraph(article);
    const target = {
      id: config.title,
      title: config.title,
      category: config.category,
      revid: config.revid,
      redirects: config.redirects,
      ...(config.themes ? { themes: config.themes } : {}),
    };
    const turn = () => this.events.filter(isMove).length + 1;
    const hooks: CallHooks = {
      retrying: (side, r) => {
        if (side === "guesser" || side === "answerer") this.emit({ type: "retrying", side, turn: turn(), attempt: r.attempt, seconds: Math.ceil(r.waitMs / 1000) });
      },
      // Back to plain thinking, which clears the viewer's "trying again" line.
      recovered: (side) => {
        if (side === "guesser" || side === "answerer") thinking(side);
      },
      gaveUp: (side, model, e) => console.error("model call gave up", { game: config.id, side, turn: turn(), model, attempts: e.attempts }),
    };
    // Auto games check per-model daily budgets at game start only; once started,
    // let them finish cleanly while still billing every turn via addCost.
    const enforceBudget = !(config.guesserAuto || config.answererAuto);
    const metered = (side: CallSide, done = 0) => new MeteredClient(deps.chat, side, deps.callsPerSide, deps.budget, done, hooks, enforceBudget);
    const guesserClient = metered("guesser", from?.guesserCalls ?? from?.guesser.usage.calls);
    const answererClient = metered("answerer", from?.answererCalls ?? from?.answerer.usage.calls);
    const guesser = new LlmGuesser(guesserClient, from?.guesserModel ?? config.guesser, signal);
    const answererModel = from?.answererModel ?? config.answerer;
    const answerer = new LlmAnswerer(answererClient, answererModel, target, article, true, signal, {
      effort: answererEffortFor(answererModel),
      maxBashRounds: MAX_BASH_ROUNDS,
    });
    const jev = meteredJev(deps.jev, deps.budget);
    const judge = new JevJudge(jev, target, summary);
    if (from) {
      guesser.restore(from.guesser);
      answerer.restore(from.answerer);
      judge.usage = structuredClone(from.judge);
    }
    let guesserPrior: Message[] = structuredClone(from?.guesserPrior ?? []);
    const moves = () => this.events.filter((e): e is GameEvent => e.type === "question" || e.type === "guess");
    const failoverOpts = {
      usable: (m: string) => deps.budget?.modelUsable?.(m) ?? true,
      trip: (m: string, reason: "key" | "outage") => deps.budget?.markModelUnavailable?.(m, reason),
      canRetry: () => !signal.aborted,
      onHandoff: (role: Side) => (fromModel: string, to: string, kind: FailoverKind, e: unknown) => {
        console.error("model handoff", { game: config.id, side: role, turn: turn(), from: fromModel, to, kind, error: (e as Error).message });
        this.emit({ type: "model", side: role, model: to });
      },
    };
    const gf = new Failover<LlmGuesser>({
      ...failoverOpts,
      role: "guesser",
      current: guesser,
      model: guesser.model,
      candidates: config.guesserAuto ? (deps.fallback?.guesser ?? []) : [],
      onHandoff: failoverOpts.onHandoff("guesser"),
      spawn: (model, old) => {
        guesserPrior = [...guesserPrior, ...structuredClone(old.messages)];
        return new LlmGuesser(guesserClient, model, signal).carryOver(old);
      },
    });
    const af = new Failover<LlmAnswerer>({
      ...failoverOpts,
      role: "answerer",
      current: answerer,
      model: answerer.model,
      candidates: config.answererAuto ? (deps.fallback?.answerer ?? []) : [],
      onHandoff: failoverOpts.onHandoff("answerer"),
      spawn: (model, old) =>
        new LlmAnswerer(answererClient, model, target, article, true, signal, {
          effort: answererEffortFor(model),
          maxBashRounds: MAX_BASH_ROUNDS,
        }).carryOver(
          old,
          moves().flatMap((e) => (e.type === "guess" && !e.correct ? [e.guess] : [])),
        ),
    });
    let checkpoint: Checkpoint | undefined = from;
    const thinking = (side: Side | "judge", text?: string) => this.emit({ type: "thinking", side, turn: turn(), ...(text === undefined ? {} : { text }) });
    const brief = () => handoffBrief(config.revealCategory ? config.category : null, moves());

    const models = () => ({
      ...(gf.model !== config.guesser ? { guesserModel: gf.model } : {}),
      ...(af.model !== config.answerer ? { answererModel: af.model } : {}),
      ...(guesserPrior.length ? { guesserPrior: structuredClone(guesserPrior) } : {}),
    });

    const buildCheckpoint = (p: PlayState): Checkpoint => ({
      play: p,
      guesser: gf.current.snapshot(),
      answerer: af.current.snapshot(),
      judge: structuredClone(judge.usage),
      guesserCalls: guesserClient.callCount,
      answererCalls: answererClient.callCount,
      ...models(),
    });

    return {
      transcript: (): Transcript =>
        structuredClone({ guesser: [...guesserPrior, ...gf.current.messages], answerer: { system: af.current.system, turns: af.current.turns } }),
      usage: (): GameResult["usage"] => structuredClone({ guesser: gf.current.usage, answerer: af.current.usage, judge: judge.usage }),
      currentModels: () => ({ guesser: gf.model, answerer: af.model }),
      timedOut: () => signal.aborted,
      snapshot: (p: PlayState): Checkpoint => buildCheckpoint(p),
      // The last checkpoint, with usage and call counts as of now so calls since then still count.
      saved: (): Checkpoint | undefined =>
        checkpoint && {
          ...checkpoint,
          guesser: { ...checkpoint.guesser, usage: gf.current.usage },
          answerer: { ...checkpoint.answerer, usage: af.current.usage },
          judge: structuredClone(judge.usage),
          guesserCalls: guesserClient.callCount,
          answererCalls: answererClient.callCount,
        },
      step: async () => {
        if (!from) {
          this.emit({
            type: "start",
            id: config.id,
            title: config.title,
            category: config.category,
            revealCategory: config.revealCategory,
            guesser: config.guesser,
            answerer: config.answerer,
            ...(config.sourceGame ? { sourceGame: config.sourceGame } : {}),
          });
        } else {
          this.reconcileAnnouncedModel("guesser", gf.model);
          this.reconcileAnnouncedModel("answerer", af.model);
        }
        const out = await playStep({
          id: config.id,
          target,
          guesser: {
            next: (input, onNudge) =>
              (thinking("guesser"),
              gf.run((g, fresh, hasFallback) =>
                guesserClient.withPatience(hasFallback ? FAILOVER_PATIENCE_MS : undefined, () => g.next(fresh ? brief() : input, onNudge)),
              )),
          },
          checkQuestionWin: async (question, events) => {
            thinking("answerer", question);
            // Only a shortcut to a win: if it fails, the answerer takes the question.
            try {
              // Few attempts: an outage shouldn't stall every question or use up subrequests.
              const evaluated = await evaluateHumanTurn(jev, target, summary, events, question, { attempts: 2 });
              if (evaluated.usage) addUsage(judge.usage, evaluated.usage);
              if (evaluated.kind === "guess" && evaluated.correct) {
                return {
                  guess: evaluated.guess,
                  method: evaluated.method,
                  ...(evaluated.probability !== undefined ? { probability: evaluated.probability } : {}),
                };
              }
            } catch (e) {
              if (e instanceof SubrequestBudgetError) throw e;
              console.error("question win check failed", { game: config.id, error: (e as Error).message });
            }
            return null;
          },
          answerer: {
            answer: (q) =>
              af.run((a, _fresh, hasFallback) =>
                answererClient.withPatience(hasFallback ? FAILOVER_PATIENCE_MS : undefined, () => a.answer(q)),
              ),
            noteWrongGuess: (g) => af.current.noteWrongGuess(g),
          },
          judge: { judge: (g) => (thinking("judge", g), judge.judge(g)) },
          guesserModel: config.guesser,
          answererModel: config.answerer,
          revealCategory: config.revealCategory,
          onEvent: (e) => this.emit(e),
          usage: () => ({ guesser: gf.current.usage, answerer: af.current.usage, judge: judge.usage }),
          now,
          pauseOn: (e) => pauseReason(e, signal.aborted) !== null || e instanceof SubrequestBudgetError,
          from: from?.play,
          onCheckpoint: (p) => {
            checkpoint = buildCheckpoint(p);
          },
        });
        if (!out.done) return out;
        // The result names the models that finished the game.
        return { ...out, result: { ...out.result, guesser: gf.model, answerer: af.model } };
      },
    };
  }

  private abandoned(config: GameConfig, reason: string, saved?: Checkpoint, now = Date.now): GameResult {
    const streamEvents = this.events.filter((e): e is GameEvent => e.type === "question" || e.type === "guess" || e.type === "nudge");
    const savedEvents = saved?.play.events ?? [];
    const events = streamEvents.length >= savedEvents.length ? streamEvents : savedEvents;
    const startedAt = saved ? new Date(saved.play.startedAt).toISOString() : new Date(now()).toISOString();
    return {
      id: config.id,
      target: { id: config.title, title: config.title, category: config.category, revid: config.revid },
      guesser: saved?.guesserModel ?? config.guesser,
      ...(config.guesserAuto ? { guesserAuto: true } : {}),
      answerer: saved?.answererModel ?? config.answerer,
      ...(config.answererAuto ? { answererAuto: true } : {}),
      revealCategory: config.revealCategory,
      outcome: "error",
      reason,
      turnsUsed: events.filter((e) => e.type !== "nudge").length,
      events,
      usage: saved ? { guesser: saved.guesser.usage, answerer: saved.answerer.usage, judge: saved.judge } : { guesser: emptyUsage(), answerer: emptyUsage(), judge: emptyUsage() },
      durationMs: 0,
      startedAt,
      ...(config.sourceGame ? { sourceGame: config.sourceGame } : {}),
    };
  }

  // Plays a single turn of an interactive human-guesser game. Serialized per
  // game; never leaks secret-bearing fields on live events or responses.
  async playTurn(input: HumanTurnInput, depsFor: (config: GameConfig) => RunDeps, now = Date.now): Promise<TurnResult> {
    const config = await this.store.get<GameConfig>("config");
    if (!config) return { ok: false, code: "not_found", message: "Game not found." };
    if (config.mode !== "human") return { ok: false, code: "not_human", message: "That game isn't interactive." };
    if (!(await this.verifyPlayToken(config, input.playToken))) return { ok: false, code: "forbidden", message: "That game isn't yours." };
    const status = await this.store.get<Status>("status");
    if (status === "done") return { ok: false, code: "finished", message: "That game is already over." };
    if (this.turnInFlight) return { ok: false, code: "busy", message: "Wait for the answer first." };

    let deps: RunDeps;
    try {
      deps = depsFor(config);
    } catch (e) {
      return { ok: false, code: "error", message: (e as Error).message || "Couldn't answer right now." };
    }

    this.turnInFlight = true;
    let prevAnswererModel: string | undefined;
    let handoffBroadcasted = false;
    try {
      await this.load();
      const state = (await this.store.get<HumanState>("human")) ?? { turn: 0, startedAt: now(), judge: emptyUsage(), events: [] };
      if (state.turn >= MAX_TURNS) return { ok: false, code: "finished", message: "That game is already over." };
      // Human Auto games check their pinned tier's daily budget at game start only;
      // once started, let them finish while still billing every turn via addCost.
      if (deps.budget && !config.answererAuto && !(await deps.budget.budgetLeft())) {
        return { ok: false, code: "budget", message: "Free games are out of budget for today." };
      }

      const turn = state.turn + 1;
      const target = {
        id: config.title,
        title: config.title,
        category: config.category,
        revid: config.revid,
        redirects: config.redirects,
        themes: config.themes ?? [],
      };
      const turnTimeout = () => AbortSignal.timeout(deps.timeoutMs ?? TURN_TIMEOUT_MS);
      const hooks: CallHooks = {
        retrying: (side, r) => {
          if (side === "answerer") this.broadcast({ type: "retrying", side: "answerer", turn, attempt: r.attempt, seconds: Math.ceil(r.waitMs / 1000) });
        },
        recovered: (side) => {
          if (side === "answerer") this.broadcast({ type: "thinking", side: "answerer", turn, text: input.text });
        },
        gaveUp: (side, model, e) => console.error("model call gave up", { game: config.id, side, turn, model, attempts: e.attempts }),
      };
      const answererClient = new MeteredClient(deps.chat, "answerer", deps.callsPerSide, deps.budget, state.answerer?.usage.calls ?? 0, hooks, !config.answererAuto);
      const answererModel = state.answererModel ?? config.answerer;
      prevAnswererModel = answererModel;
      const answerer = new LlmAnswerer(answererClient, answererModel, target, config.article, true, turnTimeout(), {
        effort: answererEffortFor(answererModel),
        maxBashRounds: MAX_BASH_ROUNDS,
      });
      if (state.answerer) answerer.restore(state.answerer);
      // Each model handed the turn gets its own timeout, so one that hung can be replaced.
      const af = new Failover<LlmAnswerer>({
        role: "answerer",
        current: answerer,
        model: answerer.model,
        candidates: config.answererAuto ? (deps.fallback?.answerer ?? []) : [],
        usable: (m) => deps.budget?.modelUsable?.(m) ?? true,
        trip: (m, reason) => deps.budget?.markModelUnavailable?.(m, reason),
        onHandoff: (fromModel, to, kind, e) => {
          console.error("model handoff", { game: config.id, side: "answerer", turn, from: fromModel, to, kind, error: (e as Error).message });
          handoffBroadcasted = true;
          this.broadcast({ type: "model", side: "answerer", model: to });
        },
        spawn: (model, old) =>
          new LlmAnswerer(answererClient, model, target, config.article, true, turnTimeout(), {
            effort: answererEffortFor(model),
            maxBashRounds: MAX_BASH_ROUNDS,
          }).carryOver(
            old,
            state.events.flatMap((e) => (e.type === "guess" && !e.correct ? [e.guess] : [])),
          ),
      });
      const judgeUsage = structuredClone(state.judge);
      const jev = meteredJev(deps.jev, deps.budget);

      this.broadcast({ type: "thinking", side: "answerer", turn, text: input.text });

      const evaluated = await evaluateHumanTurn(jev, target, firstParagraph(config.article), state.events, input.text);
      if (evaluated.usage) addUsage(judgeUsage, evaluated.usage);

      let fullEvent: QuestionEvent | GuessEvent;
      let liveEvent: QuestionEvent | GuessEvent;
      let won = false;

      if (evaluated.kind === "guess" && evaluated.correct) {
        fullEvent = {
          type: "guess",
          turn,
          guess: input.text,
          correct: true,
          method: evaluated.method,
          ...(evaluated.probability !== undefined ? { probability: evaluated.probability } : {}),
        };
        liveEvent = fullEvent;
        won = true;
      } else {
        const a = await af.run((cur, _fresh, hasFallback) =>
          answererClient.withPatience(hasFallback ? FAILOVER_PATIENCE_MS : undefined, () => cur.answer(input.text)),
        );
        fullEvent = { type: "question", turn, question: input.text, ...a };
        liveEvent = sanitizeLiveQuestion(fullEvent);
      }

      const nextState: HumanState = {
        turn,
        startedAt: state.startedAt,
        answerer: af.current.snapshot(),
        ...(af.model !== config.answerer ? { answererModel: af.model } : {}),
        judge: judgeUsage,
        events: [...state.events, fullEvent],
      };
      await this.store.put("human", nextState);
      if (af.model !== answererModel) {
        this.emit({ type: "model", side: "answerer", model: af.model });
      }
      handoffBroadcasted = false;
      this.emit(liveEvent);

      if (won || turn >= MAX_TURNS) {
        const result: GameResult = {
          id: config.id,
          target: { id: config.title, title: config.title, category: config.category, revid: config.revid },
          guesser: config.guesser,
          answerer: af.model,
          ...(config.answererAuto ? { answererAuto: true } : {}),
          revealCategory: config.revealCategory,
          outcome: won ? "won" : "lost",
          turnsUsed: turn,
          events: nextState.events,
          usage: { guesser: emptyUsage(), answerer: af.current.usage, judge: judgeUsage },
          durationMs: Math.max(0, now() - state.startedAt),
          startedAt: new Date(state.startedAt).toISOString(),
        };
        const transcript: Transcript = structuredClone({
          guesser: [],
          answerer: { system: af.current.system, turns: af.current.turns },
        });
        await this.finish(config, result, undefined, transcript);
        return { ok: true, event: liveEvent, result };
      }

      await this.flushWrites();
      return { ok: true, event: liveEvent };
    } catch (e) {
      if (handoffBroadcasted && prevAnswererModel) {
        this.broadcast({ type: "model", side: "answerer", model: prevAnswererModel });
      }
      if (e instanceof FailoverExhaustedError) {
        console.error("human turn: no answerer left", { game: config.id, error: (e.last as Error)?.message });
        return { ok: false, code: "unavailable", message: "Couldn't get an answer right now." };
      }
      if (e instanceof UnavailableError || (e instanceof Error && e.name === "TimeoutError")) {
        return { ok: false, code: "unavailable", message: "The model isn't responding. Try again." };
      }
      if (e instanceof InfraError && /out of budget/.test(e.message)) {
        return { ok: false, code: "budget", message: "Free games are out of budget for today." };
      }
      console.error("human turn failed", { game: config.id, error: (e as Error).message });
      return { ok: false, code: "error", message: "Couldn't get an answer. Try again." };
    } finally {
      this.turnInFlight = false;
    }
  }

  private async finishHumanForfeit(config: GameConfig, state: HumanState, reason: "gave up" | "abandoned", now: () => number): Promise<GameResult> {
    const result: GameResult = {
      id: config.id,
      target: { id: config.title, title: config.title, category: config.category, revid: config.revid },
      guesser: config.guesser,
      answerer: state.answererModel ?? config.answerer,
      ...(config.answererAuto ? { answererAuto: true } : {}),
      revealCategory: config.revealCategory,
      outcome: "forfeit",
      forfeitBy: "guesser",
      reason,
      turnsUsed: state.turn,
      events: state.events,
      usage: {
        guesser: emptyUsage(),
        answerer: state.answerer?.usage ?? emptyUsage(),
        judge: state.judge,
      },
      durationMs: Math.max(0, now() - state.startedAt),
      startedAt: new Date(state.startedAt).toISOString(),
    };
    const transcript: Transcript = {
      guesser: [],
      answerer: { system: answererSystem(config, config.article.split("\n").length), turns: state.answerer?.turns ?? [] },
    };
    await this.finish(config, result, undefined, transcript);
    return result;
  }

  // Expiry alarm timestamp for an active human game (24h from start), if any.
  async humanAlarm(): Promise<number | undefined> {
    const config = await this.store.get<GameConfig>("config");
    if (!config || config.mode !== "human") return undefined;
    const status = await this.store.get<Status>("status");
    if (status !== "human") return undefined;
    const state = await this.store.get<HumanState>("human");
    if (!state) return undefined;
    return state.startedAt + HUMAN_MAX_MS;
  }

  // Handles the Durable Object alarm for human-mode games before `run()`.
  // Returns `{ handled: false }` for AI games so the caller proceeds to `run()`.
  async expireHuman(now = Date.now): Promise<{ handled: boolean; again?: number }> {
    const config = await this.store.get<GameConfig>("config");
    if (!config || config.mode !== "human") return { handled: false };
    if (this.turnInFlight) return { handled: true, again: now() + TURN_TIMEOUT_MS };
    this.turnInFlight = true;
    try {
      const status = await this.store.get<Status>("status");
      if (status !== "human") return { handled: true };
      const state = (await this.store.get<HumanState>("human")) ?? { turn: 0, startedAt: now(), judge: emptyUsage(), events: [] };
      const deadline = state.startedAt + HUMAN_MAX_MS;
      if (now() < deadline) return { handled: true, again: deadline };
      await this.load();
      await this.finishHumanForfeit(config, state, "abandoned", now);
      return { handled: true };
    } finally {
      this.turnInFlight = false;
    }
  }

  // Ends an in-progress human game and reveals the secret.
  async giveUp(playToken?: string, now = Date.now): Promise<GiveUpResult> {
    const config = await this.store.get<GameConfig>("config");
    if (!config) return { ok: false, code: "not_found", message: "Game not found." };
    if (config.mode !== "human") return { ok: false, code: "not_human", message: "That game isn't interactive." };
    if (!(await this.verifyPlayToken(config, playToken))) return { ok: false, code: "forbidden", message: "That game isn't yours." };
    const status = await this.store.get<Status>("status");
    if (status === "done") return { ok: false, code: "finished", message: "That game is already over." };
    if (this.turnInFlight) return { ok: false, code: "busy", message: "Wait for the answer first." };

    this.turnInFlight = true;
    try {
      await this.load();
      const state = (await this.store.get<HumanState>("human")) ?? { turn: 0, startedAt: now(), judge: emptyUsage(), events: [] };
      const result = await this.finishHumanForfeit(config, state, "gave up", now);
      return { ok: true, result };
    } finally {
      this.turnInFlight = false;
    }
  }

  // Live game metadata for GET /api/games/<id>. Null if there's no such game.
  async access(playToken?: string): Promise<{ mode?: GameMode; canPlay?: boolean } | null> {
    const config = await this.store.get<GameConfig>("config");
    if (!config) return null;
    if (config.mode === "human") {
      const status = await this.store.get<Status>("status");
      const canPlay = status !== "done" && (await this.verifyPlayToken(config, playToken));
      return { mode: "human", canPlay };
    }
    return {};
  }

  // The game so far, live, paused or done, for a viewer's report. Null if there's no such game.
  async reportSource(): Promise<ReportSource | null> {
    const config = await this.store.get<GameConfig>("config");
    if (!config) return null;
    if (config.mode === "human") {
      const state = await this.store.get<HumanState>("human");
      return { title: config.title, revid: config.revid, guesser: config.guesser, answerer: config.answerer, events: state?.events ?? [] };
    }
    await this.load();
    return { title: config.title, revid: config.revid, guesser: config.guesser, answerer: config.answerer, events: this.events };
  }

  // Read-only debug view of a live, paused, or unarchived game. Strictly for
  // Cloudflare Access-gated /api/debug/* routes; never called on public routes.
  async debugSnapshot(now = Date.now): Promise<DebugGame | null> {
    const config = await this.store.get<GameConfig>("config");
    if (!config) return null;
    const rawStatus = (await this.store.get<StoredStatus>("status")) ?? (config.mode === "human" ? "human" : "pending");
    const status: RunnerStatus = rawStatus === "stepping" ? "running" : rawStatus;
    await this.load();

    const totalCost = (u: GameResult["usage"]) =>
      u.guesser.cost + u.answerer.cost + u.judge.cost + (u.notes?.cost ?? 0) + (u.recap?.cost ?? 0) + (u.coaching?.cost ?? 0);

    if (config.mode === "human") {
      const state = await this.store.get<HumanState>("human");
      const storedStartedAt = await this.store.get<number>("startedAt");
      const final = status === "done" ? await this.result() : undefined;
      const startedAtMs = state?.startedAt ?? storedStartedAt ?? now();
      const startedAt = final?.startedAt ?? new Date(startedAtMs).toISOString();
      const events = final?.events ?? state?.events ?? [];
      const answerer = final?.answerer ?? state?.answererModel ?? config.answerer;
      const usage: GameResult["usage"] = final?.usage ?? {
        guesser: emptyUsage(),
        answerer: state?.answerer?.usage ?? emptyUsage(),
        judge: state?.judge ?? emptyUsage(),
      };
      const turnsUsed = final?.turnsUsed ?? state?.turn ?? events.filter((e) => e.type !== "nudge").length;
      const result: DebugResult = final ?? {
        id: config.id,
        target: { id: config.title, title: config.title, category: config.category, revid: config.revid },
        guesser: config.guesser,
        answerer,
        ...(config.answererAuto ? { answererAuto: true } : {}),
        revealCategory: config.revealCategory,
        outcome: null,
        turnsUsed,
        events,
        usage,
        durationMs: Math.max(0, now() - startedAtMs),
        startedAt,
      };
      const rawTranscript: Transcript = {
        guesser: [],
        answerer: {
          system: answererSystem(config, config.article.split("\n").length),
          turns: state?.answerer?.turns ?? [],
        },
      };
      return {
        live: true,
        status,
        startedAt,
        game: {
          id: config.id,
          finished_at: null,
          target_title: config.title,
          target_revid: config.revid,
          category: config.category,
          guesser: config.guesser,
          answerer,
          reveal_category: config.revealCategory ? 1 : 0,
          outcome: result.outcome,
          turns_used: turnsUsed,
          cost_usd: totalCost(usage),
          free: 1,
          app_version: this.appVersion,
        },
        result,
        transcript: debugTranscript(rawTranscript, result),
      };
    }

    const step = await this.store.get<StepState>("step");
    const paused = await this.store.get<Paused>("paused");
    const storedStartedAt = await this.store.get<number>("startedAt");
    const final = status === "done" ? await this.result() : undefined;
    const liveSession = rawStatus === "running" ? this.activeSession : null;
    const saved: Checkpoint | undefined =
      rawStatus === "stepping"
        ? step
        : rawStatus === "paused" || rawStatus === "resuming"
          ? paused
          : rawStatus === "running"
            ? fresherCheckpoint(paused, step)
            : undefined;

    const startedAtMs = liveSession?.startedAt ?? saved?.play.startedAt ?? storedStartedAt ?? now();
    const startedAt = final?.startedAt ?? new Date(startedAtMs).toISOString();
    const streamMoves = this.events.filter((e): e is GameEvent => e.type === "question" || e.type === "guess" || e.type === "nudge");
    const savedMoves = saved?.play.events ?? [];
    const events = final?.events ?? (streamMoves.length >= savedMoves.length ? streamMoves : savedMoves);
    const activeModels = liveSession?.currentModels();
    const guesser = final?.guesser ?? activeModels?.guesser ?? saved?.guesserModel ?? config.guesser;
    const answerer = final?.answerer ?? activeModels?.answerer ?? saved?.answererModel ?? config.answerer;
    const usage: GameResult["usage"] = final?.usage ??
      liveSession?.usage() ??
      (saved
        ? { guesser: saved.guesser.usage, answerer: saved.answerer.usage, judge: saved.judge }
        : { guesser: emptyUsage(), answerer: emptyUsage(), judge: emptyUsage() });
    const turnsUsed = final?.turnsUsed ?? events.filter((e) => e.type !== "nudge").length;
    const reason = final?.reason ?? (status === "paused" || status === "resuming" ? paused?.problem : undefined);

    const result: DebugResult = final ?? {
      id: config.id,
      target: { id: config.title, title: config.title, category: config.category, revid: config.revid },
      guesser,
      ...(config.guesserAuto ? { guesserAuto: true } : {}),
      answerer,
      ...(config.answererAuto ? { answererAuto: true } : {}),
      revealCategory: config.revealCategory,
      outcome: null,
      ...(reason ? { reason } : {}),
      turnsUsed,
      events,
      usage,
      durationMs: Math.max(0, now() - startedAtMs),
      startedAt,
      ...(config.sourceGame ? { sourceGame: config.sourceGame } : {}),
    };

    let rawTranscript: Transcript | null = null;
    if (liveSession) {
      rawTranscript = liveSession.transcript();
    } else if (saved && streamMoves.length <= savedMoves.length) {
      rawTranscript = savedTranscript(config, saved);
    } else if (status === "pending") {
      rawTranscript = {
        guesser: [],
        answerer: { system: answererSystem(config, config.article.split("\n").length), turns: [] },
      };
    }

    return {
      live: true,
      status,
      startedAt,
      game: {
        id: config.id,
        finished_at: null,
        target_title: config.title,
        target_revid: config.revid,
        category: config.category,
        guesser,
        answerer,
        reveal_category: config.revealCategory ? 1 : 0,
        outcome: result.outcome,
        turns_used: turnsUsed,
        cost_usd: totalCost(usage),
        free: 1,
        app_version: this.appVersion,
      },
      result,
      transcript: rawTranscript ? debugTranscript(rawTranscript, result) : null,
    };
  }

  // The final result: with the recap, once there's been one.
  async result(): Promise<GameResult | undefined> {
    await this.load();
    const final = await this.store.get<GameResult>("result");
    if (final) return final;
    const last = this.events.findLast((e) => e.type === "result");
    return last?.type === "result" ? last.result : undefined;
  }

  // Server-sent events: everything after `after` (an event index), then live
  // events until the result.
  async stream(after: number): Promise<Response | null> {
    if (!(await this.store.get("config"))) return null;
    await this.load();
    const enc = new TextEncoder();
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let send: ((seq: number | null, e: StreamEvent) => void) | undefined;
    let closed = false;
    const stop = () => {
      closed = true;
      if (heartbeat !== undefined) clearInterval(heartbeat);
      if (send) this.subs.delete(send);
    };
    const body = new ReadableStream<Uint8Array>({
      start: (c) => {
        send = (seq, e) => {
          if (seq !== null && seq <= after) return;
          if (closed) return;
          const prefix = seq === null ? "" : `id: ${seq}\n`;
          c.enqueue(enc.encode(`${prefix}data: ${JSON.stringify(e)}\n\n`));
          if (isEnd(e)) {
            stop();
            c.close();
          }
        };
        this.events.forEach((e, seq) => send!(seq, e));
        // A recap that never came (the object restarted mid-call) won't come now.
        const last = this.events.at(-1);
        if (isEnd(last) || (last?.type === "result" && !this.running)) {
          if (!closed) {
            stop();
            c.close();
          }
          return;
        }
        this.subs.add(send);
        heartbeat = setInterval(() => {
          try {
            c.enqueue(enc.encode(": ping\n\n"));
          } catch {
            stop();
          }
        }, HEARTBEAT_MS);
      },
      cancel: stop,
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
  }
}
