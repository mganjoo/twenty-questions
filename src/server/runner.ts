import { type AnswererSnapshot, LlmAnswerer, answererSystem } from "../engine/answerer";
import { type PlayState, play } from "../engine/game";
import { type GuesserSnapshot, LlmGuesser, handoffBrief } from "../engine/guesser";
import type { JevClient } from "../engine/jev";
import { JevJudge, evaluateHumanTurn } from "../engine/judge";
import { type ChatClient, type ChatRequest, InfraError, type Message, type RetryInfo, UnavailableError } from "../engine/chat";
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
}

// pending → running → done, or running → paused (a model stayed unavailable)
// → resuming (a viewer asked to carry on) → running.
// Human-guesser games stay in `human` until won, out of turns, or given up.
export type RunnerStatus = "pending" | "running" | "paused" | "resuming" | "human" | "done";
type Status = RunnerStatus;

// Everything needed to carry on a paused game.
interface Paused {
  at: number;
  problem: PauseReason;
  play: PlayState;
  guesser: GuesserSnapshot;
  answerer: AnswererSnapshot;
  judge: Usage;
  // Set once a role has handed over to another model mid-game.
  guesserModel?: string;
  answererModel?: string;
  // Earlier guessers' messages, for the transcript.
  guesserPrior?: Message[];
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

// A paused game's transcript, as of its last checkpoint.
function savedTranscript(config: GameConfig, p: Pick<Paused, "guesser" | "answerer" | "guesserPrior">): Transcript {
  return {
    guesser: [...(p.guesserPrior ?? []), ...p.guesser.messages],
    answerer: {
      system: answererSystem(config, config.article.split("\n").length),
      turns: p.answerer.turns ?? [],
    },
  };
}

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
        answerer: config.answererAuto ? AUTO_MODEL : config.answerer,
        mode: "human",
      });
      await Promise.all(this.writes);
      this.writes = [];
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
    await Promise.all(this.writes);
    this.writes = [];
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
      await Promise.all(this.writes);
      this.writes = [];
      await this.store.put("result", result);
    }
    // After the result is out, so a failed save never changes what the viewer sees.
    try {
      await this.archive?.save(config, result, transcript);
    } catch (e) {
      console.error("couldn't save game", config.id, (e as Error).message);
    }
  }

  // Plays the game until it ends or pauses. Called from the Durable Object's
  // alarm, so it runs whether or not anyone is watching. If a previous attempt
  // died midway (the isolate was restarted), the game can't be picked up, so it
  // ends as an error. Returns when to be called again, if ever.
  async run(depsFor: (config: GameConfig) => RunDeps, now = Date.now): Promise<number | undefined> {
    if (this.running) return;
    this.running = true;
    let release: (() => Awaitable<void>) | undefined;
    try {
      const config = await this.store.get<GameConfig>("config");
      const status = await this.store.get<Status>("status");
      await this.load();
      if (!config || status === "done" || status === "human" || config.mode === "human") return;
      if (status === "running") return void (await this.finish(config, this.abandoned(config, "interrupted")));
      const paused = await this.store.get<Paused>("paused");
      if (status === "paused") {
        if (now() - paused!.at < PAUSE_MS) return paused!.at + PAUSE_MS;
        return void (await this.finish(config, this.abandoned(config, "paused too long", paused), undefined, savedTranscript(config, paused!)));
      }
      let deps: RunDeps;
      try {
        deps = depsFor(config);
      } catch (e) {
        await this.finish(config, this.abandoned(config, (e as Error).message, paused), undefined, paused ? savedTranscript(config, paused) : undefined);
        return;
      }
      release = deps.budget?.releaseGame ? () => deps.budget!.releaseGame!(config.id) : undefined;
      await this.store.put("status", "running" satisfies Status);
      if (status === "resuming") this.emit({ type: "resumed" });
      const storedStartedAt = await this.store.get<number>("startedAt");
      const session = this.session(config, deps, status === "resuming" ? paused : undefined);
      this.activeSession = {
        transcript: session.transcript,
        usage: session.usage,
        currentModels: session.currentModels,
        startedAt: paused?.play.startedAt ?? storedStartedAt ?? now(),
      };
      try {
        const raw = await session.play();
        const result: GameResult = {
          ...raw,
          ...(config.guesserAuto ? { guesserAuto: true } : {}),
          ...(config.answererAuto ? { answererAuto: true } : {}),
          ...(config.sourceGame ? { sourceGame: config.sourceGame } : {}),
        };
        await this.finish(config, result, { recap: session.recap, coaching: session.coaching }, session.transcript());
      } catch (e) {
        const reason = pauseReason(e, session.timedOut());
        if (!reason) {
          await this.finish(config, this.abandoned(config, `unexpected: ${(e as Error).stack ?? e}`, session.saved()), undefined, session.transcript());
          return;
        }
        const saved = session.saved()!;
        // A resume that got nowhere keeps the first pause's clock, so the hour can't be stretched.
        const stuck = status === "resuming" && paused && saved.play.events.length === paused.play.events.length;
        const p = { ...saved, at: stuck ? paused.at : now(), problem: reason };
        const turn = p.play.turn + (p.play.action ? 0 : 1);
        console.error("game paused", { game: config.id, reason, turn, guesser: config.guesser, answerer: config.answerer, error: (e as Error).message });
        this.emit({ type: "paused", reason, turn });
        await Promise.all(this.writes);
        await this.store.put("paused", p);
        await this.store.put("status", "paused" satisfies Status);
        return p.at + PAUSE_MS;
      }
    } finally {
      this.activeSession = null;
      try {
        await release?.();
      } catch (e) {
        console.error("couldn't release free game slot", (e as Error).name);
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

  private session(config: GameConfig, deps: RunDeps, from?: Paused) {
    const signal = AbortSignal.timeout(deps.timeoutMs ?? GAME_TIMEOUT_MS);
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
    const guesserClient = metered("guesser", from?.guesser.usage.calls);
    const answererClient = metered("answerer", from?.answerer.usage.calls);
    const guesser = new LlmGuesser(guesserClient, from?.guesserModel ?? config.guesser, signal);
    const answererModel = from?.answererModel ?? config.answerer;
    const answerer = new LlmAnswerer(answererClient, answererModel, target, article, true, signal, {
      effort: answererEffortFor(answererModel),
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
      onHandoff: (role: Side) => (fromModel: string, to: string, kind: FailoverKind, e: unknown) =>
        console.error("model handoff", { game: config.id, side: role, turn: turn(), from: fromModel, to, kind, error: (e as Error).message }),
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
        }).carryOver(
          old,
          moves().flatMap((e) => (e.type === "guess" && !e.correct ? [e.guess] : [])),
        ),
    });
    let checkpoint: Omit<Paused, "at" | "problem"> | undefined = from;
    const thinking = (side: Side | "judge", text?: string) => this.emit({ type: "thinking", side, turn: turn(), ...(text === undefined ? {} : { text }) });
    const brief = () => handoffBrief(config.revealCategory ? config.category : null, moves());

    // The recap (and optional strategy comparison) are written by whichever guesser finished the game.
    const recap: Recapper | undefined = deps.recap ? (r) => writeRecap(metered("recap"), gf.model, r, undefined, deps.recapTimeoutMs) : undefined;
    const coaching: Coacher | undefined =
      deps.recap && config.sourceGame && config.sourceEvents
        ? (r) =>
            writeCoaching(
              metered("coaching"),
              gf.model,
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
    const models = () => ({
      ...(gf.model !== config.guesser ? { guesserModel: gf.model } : {}),
      ...(af.model !== config.answerer ? { answererModel: af.model } : {}),
      ...(guesserPrior.length ? { guesserPrior: structuredClone(guesserPrior) } : {}),
    });

    return {
      recap,
      coaching,
      transcript: (): Transcript =>
        structuredClone({ guesser: [...guesserPrior, ...gf.current.messages], answerer: { system: af.current.system, turns: af.current.turns } }),
      usage: (): GameResult["usage"] => structuredClone({ guesser: gf.current.usage, answerer: af.current.usage, judge: judge.usage }),
      currentModels: () => ({ guesser: gf.model, answerer: af.model }),
      timedOut: () => signal.aborted,
      // The last checkpoint, with usage as of now so calls since then still count.
      saved: () =>
        checkpoint && {
          ...checkpoint,
          guesser: { ...checkpoint.guesser, usage: gf.current.usage },
          answerer: { ...checkpoint.answerer, usage: af.current.usage },
          judge: judge.usage,
        },
      play: async () => {
        if (!from)
          this.emit({
            type: "start",
            id: config.id,
            title: config.title,
            category: config.category,
            revealCategory: config.revealCategory,
            guesser: config.guesserAuto ? AUTO_MODEL : config.guesser,
            answerer: config.answererAuto ? AUTO_MODEL : config.answerer,
            ...(config.sourceGame ? { sourceGame: config.sourceGame } : {}),
          });
        const result = await play({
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
              const evaluated = await evaluateHumanTurn(jev, target, summary, events, question);
              if (evaluated.usage) addUsage(judge.usage, evaluated.usage);
              if (evaluated.kind === "guess" && evaluated.correct) {
                return {
                  guess: evaluated.guess,
                  method: evaluated.method,
                  ...(evaluated.probability !== undefined ? { probability: evaluated.probability } : {}),
                };
              }
            } catch (e) {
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
          pauseOn: (e) => pauseReason(e, signal.aborted) !== null,
          from: from?.play,
          onCheckpoint: (p) => {
            checkpoint = { play: p, guesser: gf.current.snapshot(), answerer: af.current.snapshot(), judge: structuredClone(judge.usage), ...models() };
          },
        });
        // The result names the models that finished the game.
        return { ...result, guesser: gf.model, answerer: af.model };
      },
    };
  }

  private abandoned(config: GameConfig, reason: string, saved?: Omit<Paused, "at" | "problem">): GameResult {
    const events = saved?.play.events ?? this.events.filter((e): e is GameEvent => e.type === "question" || e.type === "guess" || e.type === "nudge");
    const now = new Date().toISOString();
    return {
      id: config.id,
      target: { id: config.title, title: config.title, category: config.category, revid: config.revid },
      guesser: config.guesser,
      ...(config.guesserAuto ? { guesserAuto: true } : {}),
      answerer: config.answerer,
      ...(config.answererAuto ? { answererAuto: true } : {}),
      revealCategory: config.revealCategory,
      outcome: "error",
      reason,
      turnsUsed: events.filter((e) => e.type !== "nudge").length,
      events,
      usage: saved ? { guesser: saved.guesser.usage, answerer: saved.answerer.usage, judge: saved.judge } : { guesser: emptyUsage(), answerer: emptyUsage(), judge: emptyUsage() },
      durationMs: 0,
      startedAt: saved ? new Date(saved.play.startedAt).toISOString() : now,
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
      const answerer = new LlmAnswerer(answererClient, answererModel, target, config.article, true, turnTimeout(), {
        effort: answererEffortFor(answererModel),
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
        onHandoff: (fromModel, to, kind, e) => console.error("model handoff", { game: config.id, side: "answerer", turn, from: fromModel, to, kind, error: (e as Error).message }),
        spawn: (model, old) =>
          new LlmAnswerer(answererClient, model, target, config.article, true, turnTimeout(), {
            effort: answererEffortFor(model),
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

      await Promise.all(this.writes);
      this.writes = [];
      return { ok: true, event: liveEvent };
    } catch (e) {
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
    const status = (await this.store.get<RunnerStatus>("status")) ?? (config.mode === "human" ? "human" : "pending");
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

    const paused = await this.store.get<Paused>("paused");
    const storedStartedAt = await this.store.get<number>("startedAt");
    const final = status === "done" ? await this.result() : undefined;
    const liveSession = status === "running" ? this.activeSession : null;

    const startedAtMs = liveSession?.startedAt ?? paused?.play.startedAt ?? storedStartedAt ?? now();
    const startedAt = final?.startedAt ?? new Date(startedAtMs).toISOString();
    const streamMoves = this.events.filter((e): e is GameEvent => e.type === "question" || e.type === "guess" || e.type === "nudge");
    const pausedMoves = paused?.play.events ?? [];
    const events = final?.events ?? (streamMoves.length >= pausedMoves.length ? streamMoves : pausedMoves);
    const activeModels = liveSession?.currentModels();
    const guesser = final?.guesser ?? activeModels?.guesser ?? paused?.guesserModel ?? config.guesser;
    const answerer = final?.answerer ?? activeModels?.answerer ?? paused?.answererModel ?? config.answerer;
    const usage: GameResult["usage"] = final?.usage ??
      liveSession?.usage() ??
      (paused
        ? { guesser: paused.guesser.usage, answerer: paused.answerer.usage, judge: paused.judge }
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
    } else if (paused && streamMoves.length <= pausedMoves.length) {
      rawTranscript = savedTranscript(config, paused);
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
