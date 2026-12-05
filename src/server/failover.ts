import { AnswerFormatError } from "../engine/answerer";
import { InfraError, KeyError, ModelError, UnavailableError } from "../engine/chat";

type Awaitable<T> = T | Promise<T>;

// Why a model call failed in a way another model might not: the site's key for
// it was refused (e.g. that vendor's credit ran out), it stayed unavailable or
// timed out, or the provider refused the content.
export type FailoverKind = "key" | "outage" | "refusal";

export function failoverKind(e: unknown): FailoverKind | null {
  if (e instanceof KeyError) return "key";
  if (e instanceof UnavailableError) return "outage";
  if (e instanceof Error && e.name === "TimeoutError") return "outage";
  if (e instanceof ModelError && !(e instanceof AnswerFormatError) && /^refused\b/.test(e.message)) return "refusal";
  return null;
}

// Every model in a role's preference list failed on the same turn.
export class FailoverExhaustedError extends InfraError {
  constructor(
    readonly role: "guesser" | "answerer",
    readonly last: unknown,
  ) {
    super(`no ${role} model left to fall back to`);
  }
}

export interface FailoverOptions<T> {
  role: "guesser" | "answerer";
  current: T;
  model: string;
  // The role's preference list. Empty turns failover off: errors pass through.
  candidates: readonly string[];
  usable?: (model: string) => Awaitable<boolean>;
  // Called for key problems and outages, not refusals: a refusal is about this
  // article, and the model is fine for others.
  trip?: (model: string, reason: "key" | "outage") => Awaitable<void>;
  // A fresh instance on `model` that carries on from `from`.
  spawn: (model: string, from: T) => T;
  // False once failing over can't help (the whole game has timed out).
  canRetry?: () => boolean;
  onHandoff?: (from: string, to: string, kind: FailoverKind, e: unknown) => void;
}

// Retry patience (ms) when another usable fallback model remains in the role's
// preference list: long enough to ride out a brief blip after dropping flex,
// without stalling the player for the full two-minute last-resort patience.
export const FAILOVER_PATIENCE_MS = 15_000;

// Holds a role's current guesser or answerer and, on a failure another model
// might not have, hands the turn to the next model in the preference list.
export class Failover<T> {
  current: T;
  model: string;

  constructor(private readonly o: FailoverOptions<T>) {
    this.current = o.current;
    this.model = o.model;
  }

  // True when failover is enabled and at least one untried candidate is usable.
  async hasFallback(tried: ReadonlySet<string> = new Set([this.model])): Promise<boolean> {
    if (!this.o.candidates.length || this.o.canRetry?.() === false) return false;
    return (await this.nextCandidate(tried)) !== null;
  }

  // `fresh` is true on the first call to an instance spawned during this run;
  // `hasFallback` is true when at least one other usable candidate remains.
  async run<R>(fn: (inst: T, fresh: boolean, hasFallback: boolean) => Promise<R>): Promise<R> {
    const tried = new Set([this.model]);
    let fresh = false;
    for (;;) {
      const hasFallback = await this.hasFallback(tried);
      try {
        return await fn(this.current, fresh, hasFallback);
      } catch (e) {
        const kind = failoverKind(e);
        if (!kind || !this.o.candidates.length || this.o.canRetry?.() === false) throw e;
        if (kind !== "refusal") {
          try {
            await this.o.trip?.(this.model, kind);
          } catch (err) {
            console.error("couldn't trip circuit breaker", (err as Error).name);
          }
        }
        const next = await this.nextCandidate(tried);
        if (!next) throw new FailoverExhaustedError(this.o.role, e);
        tried.add(next);
        this.o.onHandoff?.(this.model, next, kind, e);
        this.current = this.o.spawn(next, this.current);
        this.model = next;
        fresh = true;
      }
    }
  }

  private async nextCandidate(tried: ReadonlySet<string>): Promise<string | null> {
    for (const m of this.o.candidates) {
      if (tried.has(m)) continue;
      let ok = true;
      try {
        ok = (await this.o.usable?.(m)) ?? true;
      } catch {}
      if (ok) return m;
    }
    return null;
  }
}
