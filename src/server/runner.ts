import { LlmAnswerer } from "../engine/answerer";
import { play } from "../engine/game";
import { LlmGuesser } from "../engine/guesser";
import type { JevClient } from "../engine/jev";
import { JevJudge } from "../engine/judge";
import { type ChatClient, type ChatRequest, InfraError } from "../engine/openrouter";
import { providerFor } from "../engine/providers";
import { firstParagraph } from "../engine/wiki";
import { type Category, type GameEvent, type GameResult, type Side, emptyUsage } from "../engine/types";
import type { StreamEvent } from "./events";

type Awaitable<T> = T | Promise<T>;

export interface GameConfig {
  id: string;
  title: string;
  revid: number;
  category: Category;
  redirects: string[];
  article: string;
  revealCategory: boolean;
  guesser: string;
  answerer: string;
  // Who pays for the model calls. 0008 adds the player's own key here.
  payer: { kind: "free"; visitor: string };
}

export interface Budget {
  budgetLeft(): Awaitable<boolean>;
  addCost(dollars: number): Awaitable<void>;
}

export interface RunDeps {
  chat: ChatClient;
  jev: JevClient;
  // Set for free games: every call is charged to the daily budget, and the game stops when it runs out.
  budget?: Budget;
  callsPerSide: number;
  timeoutMs?: number;
}

export interface RunnerStore {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  list<T>(prefix: string): Promise<Map<string, T>>;
}

type Status = "pending" | "running" | "done";

const GAME_TIMEOUT_MS = 12 * 60_000;
const HEARTBEAT_MS = 15_000;
const eventKey = (seq: number) => `e:${String(seq).padStart(5, "0")}`;

class MeteredClient implements ChatClient {
  private calls = 0;
  constructor(
    private readonly inner: ChatClient,
    private readonly side: Side,
    private readonly cap: number,
    private readonly budget?: Budget,
  ) {}

  async chat(req: ChatRequest, signal?: AbortSignal) {
    if (++this.calls > this.cap) throw new InfraError(`${this.side} went over ${this.cap} calls`);
    if (this.budget && !(await this.budget.budgetLeft())) throw new InfraError("free games are out of budget for today");
    const res = await this.inner.chat({ ...req, provider: req.provider ?? providerFor(req.model) }, signal);
    if (this.budget) await this.budget.addCost(res.usage.cost);
    return res;
  }
}

const meteredJev = (jev: JevClient, budget?: Budget): JevClient => ({
  async decide(state, questions, opts) {
    const res = await jev.decide(state, questions, opts);
    if (budget) await budget.addCost(res.usage.cost);
    return res;
  },
});

const isMove = (e: StreamEvent): e is Extract<GameEvent, { turn: number }> => e.type === "question" || e.type === "guess";

export class GameRun {
  private events: StreamEvent[] = [];
  private loaded: Promise<void> | null = null;
  private writes: Promise<void>[] = [];
  private subs = new Set<(seq: number, e: StreamEvent) => void>();
  private running = false;

  constructor(private readonly store: RunnerStore) {}

  async init(config: GameConfig): Promise<void> {
    if (await this.store.get("config")) throw new Error(`game ${config.id} already exists`);
    await this.store.put("config", config);
    await this.store.put("status", "pending" satisfies Status);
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

  private async finish(result: GameResult) {
    this.emit({ type: "result", result });
    await Promise.all(this.writes);
    await this.store.put("status", "done" satisfies Status);
  }

  // Plays the game to the end. Called from the Durable Object's alarm, so it
  // runs whether or not anyone is watching. If a previous attempt died midway
  // (the isolate was restarted), the game can't be resumed, so it ends as an error.
  async run(depsFor: (config: GameConfig) => RunDeps): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const config = await this.store.get<GameConfig>("config");
      const status = await this.store.get<Status>("status");
      await this.load();
      if (!config || status === "done") return;
      if (status === "running") return await this.finish(this.abandoned(config, "interrupted"));
      await this.store.put("status", "running" satisfies Status);
      try {
        await this.finish(await this.play(config, depsFor(config)));
      } catch (e) {
        await this.finish(this.abandoned(config, `unexpected: ${(e as Error).stack ?? e}`));
      }
    } finally {
      this.running = false;
    }
  }

  private async play(config: GameConfig, deps: RunDeps): Promise<GameResult> {
    const signal = AbortSignal.timeout(deps.timeoutMs ?? GAME_TIMEOUT_MS);
    const article = config.article;
    const target = { id: config.title, title: config.title, category: config.category, revid: config.revid, redirects: config.redirects };
    const guesser = new LlmGuesser(new MeteredClient(deps.chat, "guesser", deps.callsPerSide, deps.budget), config.guesser, signal);
    const answerer = new LlmAnswerer(new MeteredClient(deps.chat, "answerer", deps.callsPerSide, deps.budget), config.answerer, target, article, true, signal);
    const judge = new JevJudge(meteredJev(deps.jev, deps.budget), target, firstParagraph(article));
    const turn = () => this.events.filter(isMove).length + 1;
    const thinking = (side: Side | "judge") => this.emit({ type: "thinking", side, turn: turn() });

    this.emit({
      type: "start",
      id: config.id,
      title: config.title,
      category: config.category,
      revealCategory: config.revealCategory,
      guesser: config.guesser,
      answerer: config.answerer,
    });
    return play({
      id: config.id,
      target,
      guesser: { next: (input, onNudge) => (thinking("guesser"), guesser.next(input, onNudge)) },
      answerer: { answer: (q) => (thinking("answerer"), answerer.answer(q)), noteWrongGuess: (g) => answerer.noteWrongGuess(g) },
      judge: { judge: (g) => (thinking("judge"), judge.judge(g)) },
      guesserModel: config.guesser,
      answererModel: config.answerer,
      revealCategory: config.revealCategory,
      onEvent: (e) => this.emit(e),
      usage: () => ({ guesser: guesser.usage, answerer: answerer.usage, judge: judge.usage }),
    });
  }

  private abandoned(config: GameConfig, reason: string): GameResult {
    const events = this.events.filter((e): e is GameEvent => e.type === "question" || e.type === "guess" || e.type === "nudge");
    const now = new Date().toISOString();
    return {
      id: config.id,
      target: { id: config.title, title: config.title, category: config.category, revid: config.revid },
      guesser: config.guesser,
      answerer: config.answerer,
      revealCategory: config.revealCategory,
      outcome: "error",
      reason,
      turnsUsed: events.filter((e) => e.type !== "nudge").length,
      events,
      usage: { guesser: emptyUsage(), answerer: emptyUsage(), judge: emptyUsage() },
      durationMs: 0,
      startedAt: now,
    };
  }

  async result(): Promise<GameResult | undefined> {
    await this.load();
    const last = this.events.at(-1);
    return last?.type === "result" ? last.result : undefined;
  }

  // Server-sent events: everything after `after` (an event index), then live
  // events until the result.
  async stream(after: number): Promise<Response | null> {
    if (!(await this.store.get("config"))) return null;
    await this.load();
    const enc = new TextEncoder();
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let send: ((seq: number, e: StreamEvent) => void) | undefined;
    let closed = false;
    const stop = () => {
      closed = true;
      if (heartbeat !== undefined) clearInterval(heartbeat);
      if (send) this.subs.delete(send);
    };
    const body = new ReadableStream<Uint8Array>({
      start: (c) => {
        send = (seq, e) => {
          if (seq <= after || closed) return;
          c.enqueue(enc.encode(`id: ${seq}\ndata: ${JSON.stringify(e)}\n\n`));
          if (e.type === "result") {
            stop();
            c.close();
          }
        };
        this.events.forEach((e, seq) => send!(seq, e));
        if (this.events.at(-1)?.type === "result") {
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
