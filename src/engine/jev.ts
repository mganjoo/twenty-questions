import { InfraError, ModelError, SubrequestBudgetError, isSubrequestLimitError } from "./chat";
import type { Usage } from "./types";

export const JEV_MODEL = "jev-1.14.0";
const DOLLARS_PER_INPUT_TOKEN = 0.042 / 1e6;

export type JevQuestion =
  | { type: "noul"; instructions: string; criteria?: { true?: string; false?: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> };

export type JevAnswer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> };

export interface JevResult {
  answers: Record<string, JevAnswer>;
  usage: Usage;
}

export interface JevOptions {
  longContext?: boolean;
  /** Tries before giving up (default 5). */
  attempts?: number;
}

export interface JevClient {
  decide(state: unknown, questions: Record<string, JevQuestion>, opts?: JevOptions): Promise<JevResult>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class TypeSafeJev implements JevClient {
  constructor(
    private readonly apiKey: string,
    private readonly fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
    private readonly baseUrl = "https://api.typesafe.ai",
  ) {}

  async decide(state: unknown, questions: Record<string, JevQuestion>, opts: JevOptions = {}): Promise<JevResult> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
    };
    if (opts.longContext) headers["TypeSafe-Danger-Zone-Long-Context"] = "true";
    let last = "";
    for (let attempt = 0; attempt < (opts.attempts ?? 5); attempt++) {
      if (attempt) await sleep(1000 * 2 ** attempt);
      let res: Response;
      try {
        res = await this.fetchFn(`${this.baseUrl}/v1/systemone`, {
          method: "POST",
          headers,
          body: JSON.stringify({ model: JEV_MODEL, state, questions }),
          signal: AbortSignal.timeout(60_000),
        });
      } catch (e) {
        if (isSubrequestLimitError(e)) throw e instanceof SubrequestBudgetError ? e : new SubrequestBudgetError();
        last = (e as Error).message;
        continue;
      }
      const text = await res.text();
      if (res.status === 429 || res.status >= 500) {
        last = `${res.status} ${text.slice(0, 200)}`;
        continue;
      }
      if (!res.ok) throw new ModelError(`jev ${res.status}: ${text.slice(0, 300)}`);
      const data = JSON.parse(text);
      const input = data.usage?.input_tokens ?? 0;
      return {
        answers: data.answers,
        usage: { calls: 1, promptTokens: input, completionTokens: data.usage?.output_tokens ?? 0, cachedTokens: 0, cost: input * DOLLARS_PER_INPUT_TOKEN },
      };
    }
    throw new InfraError(`jev unavailable: ${last}`);
  }
}
