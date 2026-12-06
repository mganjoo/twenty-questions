import type { ChatClient } from "./chat";
import { ANSWER_TEXT } from "./rules";
import type { GameResult, Usage } from "./types";

// At the end of a won or lost site game, the guesser looks back on it in a
// short first-person paragraph, shown on the end card. Not part of benchmark runs.

export const RECAP_TIMEOUT_MS = 20_000;
export const MAX_RECAP_CHARS = 1_000;

export const wantsRecap = (r: Pick<GameResult, "outcome">) => r.outcome === "won" || r.outcome === "lost";

export const RECAP_SYSTEM = `You just played 20 Questions as the guesser: you asked yes/no questions to find a secret Wikipedia subject. Look back on the game in one short paragraph, in plain first person.

- If you won: how you narrowed it down, and which questions helped or wasted turns.
- If you lost: what you were heading for, whether a few more questions would have got you there, and what stumped you.

50 to 90 words. No headings, no lists, and don't go through every question.`;

export function recapRequest(r: GameResult): string {
  const lines: string[] = [r.revealCategory ? `You were told the category: ${r.target.category}.` : "You weren't told the category."];
  for (const e of r.events) {
    if (e.type === "question") lines.push(`${e.turn}. You asked: ${e.question} Answer: ${ANSWER_TEXT[e.answer]}`);
    else if (e.type === "guess") lines.push(`${e.turn}. You guessed: ${e.guess}. ${e.correct ? "Correct." : "Wrong."}`);
  }
  lines.push(r.outcome === "won" ? `You got it in ${r.turnsUsed}.` : `You ran out of turns. The answer was ${r.target.title}.`);
  return lines.join("\n");
}

const REFUSAL = /^(i'?m sorry|sorry,|i can'?t|i cannot|i am unable|i'm unable|as an ai)/i;

export function cleanRecap(text: string | null | undefined): string | null {
  const t = (text ?? "").trim();
  if (!t || t.length > MAX_RECAP_CHARS || REFUSAL.test(t)) return null;
  return t;
}

// Never throws: any failure means no recap.
export async function writeRecap(
  client: ChatClient,
  model: string,
  r: GameResult,
  signal?: AbortSignal,
  timeoutMs = RECAP_TIMEOUT_MS,
): Promise<{ text: string | null; usage?: Usage }> {
  const timeout = AbortSignal.timeout(timeoutMs);
  // Also raced, in case the client doesn't watch the signal.
  const timedOut = new Promise<never>((_, reject) => timeout.addEventListener("abort", () => reject(timeout.reason)));
  try {
    const call = client.chat(
      {
        model,
        messages: [
          { role: "system", content: RECAP_SYSTEM },
          { role: "user", content: recapRequest(r) },
        ],
        reasoningEffort: "low",
      },
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
    const res = await Promise.race([call, timedOut]);
    return { text: cleanRecap(res.message.content), usage: res.usage };
  } catch (e) {
    console.warn("no recap:", (e as Error).message);
    return { text: null };
  }
}
