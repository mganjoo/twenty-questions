import { GUESSER_SYSTEM, GUESSER_TOOLS } from "../engine/guesser";
import { withCacheMarker } from "../engine/openrouter";
import { providerFor } from "../engine/providers";

export const FREE_MODEL = "google/gemini-3.8-flash";
export const FREE_PAIR = { guesser: "google/gemini-4-hydrogen", answerer: "google/gemini-3.8-flash" } as const;

export interface Limits {
  dailyBudget: number;
  gamesPerVisitor: number;
  callsPerGame: number;
  judgeCallsPerVisitor: number;
}

export const DEFAULT_LIMITS: Limits = { dailyBudget: 1, gamesPerVisitor: 5, callsPerGame: 45, judgeCallsPerVisitor: 400 };

export interface CapsSnapshot {
  today: string;
  spent: number;
  games: Array<[string, number]>;
  judgeCalls: Array<[string, number]>;
  tokens: Array<[string, { visitor: string; callsLeft: number; day: string }]>;
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export class Caps {
  private today = "";
  private spent = 0;
  private games = new Map<string, number>();
  private judgeCalls = new Map<string, number>();
  private tokens = new Map<string, { visitor: string; callsLeft: number; day: string }>();

  constructor(
    readonly limits: Limits = DEFAULT_LIMITS,
    private readonly now: () => number = Date.now,
    private readonly newToken: () => string = () => crypto.randomUUID(),
  ) {}

  snapshot(): CapsSnapshot {
    return {
      today: this.today,
      spent: this.spent,
      games: [...this.games],
      judgeCalls: [...this.judgeCalls],
      tokens: [...this.tokens],
    };
  }

  restore(s: CapsSnapshot | undefined): this {
    if (!s) return this;
    this.today = s.today;
    this.spent = s.spent;
    this.games = new Map(s.games);
    this.judgeCalls = new Map(s.judgeCalls);
    this.tokens = new Map(s.tokens);
    return this;
  }

  private roll() {
    const d = day(this.now());
    if (d !== this.today) {
      this.today = d;
      this.spent = 0;
      this.games.clear();
      this.judgeCalls.clear();
      this.tokens.clear();
    }
  }

  status(visitor: string) {
    this.roll();
    const budgetLeft = this.spent < this.limits.dailyBudget;
    return { available: budgetLeft, gamesLeft: budgetLeft ? Math.max(0, this.limits.gamesPerVisitor - (this.games.get(visitor) ?? 0)) : 0 };
  }

  claimGame(visitor: string): { ok: true } | { error: string } {
    this.roll();
    if (this.spent >= this.limits.dailyBudget) return { error: "daily_budget" };
    const played = this.games.get(visitor) ?? 0;
    if (played >= this.limits.gamesPerVisitor) return { error: "visitor_limit" };
    this.games.set(visitor, played + 1);
    return { ok: true };
  }

  startGame(visitor: string): { token: string } | { error: string } {
    const claim = this.claimGame(visitor);
    if ("error" in claim) return claim;
    const token = this.newToken();
    this.tokens.set(token, { visitor, callsLeft: this.limits.callsPerGame, day: this.today });
    return { token };
  }

  useCall(token: string): boolean {
    this.roll();
    const t = this.tokens.get(token);
    if (!t || t.day !== this.today || t.callsLeft <= 0 || this.spent >= this.limits.dailyBudget) return false;
    t.callsLeft--;
    return true;
  }

  useJudge(visitor: string): boolean {
    this.roll();
    const n = this.judgeCalls.get(visitor) ?? 0;
    if (n >= this.limits.judgeCallsPerVisitor) return false;
    this.judgeCalls.set(visitor, n + 1);
    return true;
  }

  addCost(dollars: number) {
    this.roll();
    this.spent += dollars;
  }

  budgetLeft(): boolean {
    this.roll();
    return this.spent < this.limits.dailyBudget;
  }
}

const allowedTools = JSON.stringify(GUESSER_TOOLS);

export function sanitizeFreeRequest(body: any): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const messages = body?.messages;
  if (!Array.isArray(messages) || messages.length < 2 || messages.length > 120) return { ok: false, error: "bad_messages" };
  if (messages[0]?.role !== "system" || messages[0]?.content !== GUESSER_SYSTEM) return { ok: false, error: "not_a_guesser" };
  if (JSON.stringify(body.tools) !== allowedTools) return { ok: false, error: "not_a_guesser" };
  const size = JSON.stringify(messages).length;
  if (size > 200_000) return { ok: false, error: "too_large" };
  return {
    ok: true,
    body: {
      model: FREE_MODEL,
      messages: withCacheMarker(FREE_MODEL, messages),
      tools: GUESSER_TOOLS,
      tool_choice: "auto",
      parallel_tool_calls: false,
      provider: freeProvider(body.provider?.order),
    },
  };
}

// The client may drop leading tiers (a flex 429 retries on standard) but can't add any.
function freeProvider(requested: unknown) {
  const p = providerFor(FREE_MODEL)!;
  if (!Array.isArray(requested) || !requested.length) return p;
  const tail = p.order.slice(p.order.length - requested.length);
  return JSON.stringify(tail) === JSON.stringify(requested) ? { ...p, order: tail } : p;
}
