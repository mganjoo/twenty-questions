import type { ChatClient, ChatRequest, ChatResponse, RetryInfo } from "../../engine/chat";
import type { JevClient, JevQuestion, JevResult } from "../../engine/jev";

export type AnswererPhase = "cluster" | "classify" | "label" | "run";

export class AnswererBudgetExceededError extends Error {
  constructor(
    public readonly spent: number,
    public readonly budget: number,
    public readonly phase: AnswererPhase,
  ) {
    super(`budget stop in ${phase} at $${spent.toFixed(4)} (limit $${budget.toFixed(2)})`);
    this.name = "AnswererBudgetExceededError";
  }
}

export class AnswererBudgetTracker {
  readonly spent: Record<AnswererPhase, number> = { cluster: 0, classify: 0, label: 0, run: 0 };

  constructor(readonly budget: number) {
    if (!Number.isFinite(budget) || budget <= 0) {
      throw new Error(`--budget must be a positive number (got ${budget})`);
    }
  }

  totalSpent(): number {
    return this.spent.cluster + this.spent.classify + this.spent.label + this.spent.run;
  }

  remaining(): number {
    return Math.max(0, this.budget - this.totalSpent());
  }

  exhausted(): boolean {
    return this.totalSpent() >= this.budget;
  }

  check(phase: AnswererPhase): void {
    const total = this.totalSpent();
    if (total >= this.budget) {
      throw new AnswererBudgetExceededError(total, this.budget, phase);
    }
  }

  record(phase: AnswererPhase, cost: number): void {
    if (Number.isFinite(cost) && cost > 0) {
      this.spent[phase] += cost;
    }
  }

  chatFor(phase: AnswererPhase, base: ChatClient): ChatClient {
    return {
      chat: async (req: ChatRequest, signal?: AbortSignal, onRetry?: (info: RetryInfo) => void): Promise<ChatResponse> => {
        this.check(phase);
        const res = await base.chat(req, signal, onRetry);
        this.record(phase, res.usage.cost);
        return res;
      },
    };
  }

  jevFor(phase: AnswererPhase, base: JevClient): JevClient {
    return {
      decide: async (
        state: unknown,
        questions: Record<string, JevQuestion>,
        opts?: { longContext?: boolean },
      ): Promise<JevResult> => {
        this.check(phase);
        const res = await base.decide(state, questions, opts);
        this.record(phase, res.usage.cost);
        return res;
      },
    };
  }
}

/**
 * Run `fn` over `items` with at most `limit` concurrent executions.
 * Stops starting new items as soon as any invocation rejects; awaits any in-flight
 * workers before rethrowing the first error so callers can persist partial progress safely.
 */
export async function mapLimitSettled<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const out: R[] = new Array(items.length);
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let next = 0;
  let firstError: unknown;
  let hasError = false;

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (!hasError && next < items.length) {
        const i = next++;
        try {
          out[i] = await fn(items[i]!, i);
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
          break;
        }
      }
    }),
  );

  if (hasError) throw firstError;
  return out;
}
