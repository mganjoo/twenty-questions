import type { ChatClient, ChatRequest, ChatResponse, RetryInfo } from "../../engine/chat";
import type { JevClient, JevQuestion, JevResult } from "../../engine/jev";
import type { Phase } from "./types";

export class BudgetExceededError extends Error {
  constructor(
    public readonly spent: number,
    public readonly budget: number,
    public readonly phase: Phase,
  ) {
    super(`budget stop in ${phase} at $${spent.toFixed(4)} (limit $${budget.toFixed(2)})`);
    this.name = "BudgetExceededError";
  }
}

export class BudgetTracker {
  readonly spent: Record<Phase, number> = { pool: 0, search: 0, verify: 0, screen: 0 };

  constructor(readonly budget: number) {
    if (!Number.isFinite(budget) || budget <= 0) {
      throw new Error(`--budget must be a positive number (got ${budget})`);
    }
  }

  totalSpent(): number {
    return this.spent.pool + this.spent.search + this.spent.verify + this.spent.screen;
  }

  remaining(): number {
    return Math.max(0, this.budget - this.totalSpent());
  }

  exhausted(): boolean {
    return this.totalSpent() >= this.budget;
  }

  check(phase: Phase): void {
    const total = this.totalSpent();
    if (total >= this.budget) {
      throw new BudgetExceededError(total, this.budget, phase);
    }
  }

  record(phase: Phase, cost: number): void {
    if (Number.isFinite(cost) && cost > 0) {
      this.spent[phase] += cost;
    }
  }

  chatFor(phase: Phase, base: ChatClient): ChatClient {
    return {
      chat: async (req: ChatRequest, signal?: AbortSignal, onRetry?: (info: RetryInfo) => void): Promise<ChatResponse> => {
        this.check(phase);
        const res = await base.chat(req, signal, onRetry);
        this.record(phase, res.usage.cost);
        return res;
      },
    };
  }

  jevFor(phase: Phase, base: JevClient): JevClient {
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
 * Stops starting new items as soon as any invocation rejects.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let next = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (!failed && next < items.length) {
        const i = next++;
        try {
          out[i] = await fn(items[i]!, i);
        } catch (err) {
          failed = true;
          throw err;
        }
      }
    }),
  );
  return out;
}
