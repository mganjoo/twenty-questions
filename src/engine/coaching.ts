import type { ChatClient } from "./chat";
import { ANSWER_TEXT } from "./rules";
import type { GameEvent, GameResult, Usage } from "./types";

// At the end of a comparison AI game launched from a finished human game,
// compare the human's path with the AI's in plain, encouraging prose.
// Not part of benchmark runs.

export const COACHING_TIMEOUT_MS = 20_000;
export const MAX_COACHING_CHARS = 1_500;

export type CoachingHuman = Pick<GameResult, "target" | "outcome" | "turnsUsed" | "reason" | "events">;

export const wantsCoaching = (aiResult: Pick<GameResult, "outcome">, humanEvents?: readonly GameEvent[]): boolean =>
  (aiResult.outcome === "won" || aiResult.outcome === "lost") && !!humanEvents?.some((e) => e.type !== "nudge");

export const COACHING_SYSTEM = `Two players just played 20 Questions for the same secret Wikipedia subject: a human player ("you") and an AI. Both were told the category. Compare the two games directly to the human in plain, warm, matter-of-fact second person, like a sharp friend who plays a lot of 20 Questions.

- Always encourage by pointing out at least one specific move you did well: a smart narrowing split, a clean pivot, spotting the right branch, or outplaying the AI on part of the game.
- When the AI found a faster path, or you ran out of turns or gave up, give 1 or 2 concrete, transferable 20-Questions strategy tips grounded in specific turns from the two games (such as splitting big buckets like era, geography, medium, living vs. non-living, or scale early; pivoting cleanly after a "No" instead of staying in a dead branch; or holding off on narrow guesses until the field is small).
- Hard rule: never suggest moves that rely on encyclopedic knowledge or niche trivia a normal person would not reasonably know (no obscure dates, taxonomy, or specialized trivia). Only suggest habits a regular player can reuse on future games.
- When you beat or tied the AI, highlight what made your path sharper and do not invent nitpicky advice if you played cleanly.

Write 1 or 2 short paragraphs, roughly 70 to 130 words total. Plain prose only: no headings, no bullet lists, no numbered lists. Never sound like an AI coach or use generic cheerleading or clichés ("Great job!", "Impressive work!", "Nice effort!", "Overall,", "Key takeaway:", "Here are some tips:", "It's worth noting"), and avoid em dashes. Every compliment or suggestion must refer to specific turns or moves from the two games.`;

function formatOutcome(r: Pick<GameResult, "outcome" | "turnsUsed" | "reason">): string {
  const turns = `${r.turnsUsed} ${r.turnsUsed === 1 ? "turn" : "turns"}`;
  if (r.outcome === "won") return `Won in ${turns}.`;
  if (r.outcome === "lost") return `Ran out of turns (${turns}).`;
  if (r.outcome === "forfeit" && r.reason === "gave up") return `Gave up after ${turns}.`;
  return `${r.outcome} (${turns}).`;
}

function formatEvents(events: readonly GameEvent[]): string[] {
  const lines: string[] = [];
  for (const e of events) {
    if (e.type === "question") lines.push(`${e.turn}. Asked: ${e.question} Answer: ${ANSWER_TEXT[e.answer]}`);
    else if (e.type === "guess") lines.push(`${e.turn}. Guessed: ${e.guess}. ${e.correct ? "Correct." : "Wrong."}`);
  }
  return lines;
}

export function coachingRequest(human: CoachingHuman, ai: GameResult): string {
  return [
    `Secret: ${ai.target.title} (category: ${ai.target.category})`,
    "",
    `Your game: ${formatOutcome(human)}`,
    ...formatEvents(human.events),
    "",
    `AI's game: ${formatOutcome(ai)}`,
    ...formatEvents(ai.events),
  ].join("\n");
}

const REFUSAL = /^(i'?m sorry|sorry,|i can'?t|i cannot|i am unable|i'm unable|as an ai)/i;

export function cleanCoaching(text: string | null | undefined): string | null {
  const t = (text ?? "").trim();
  if (!t || t.length > MAX_COACHING_CHARS || REFUSAL.test(t)) return null;
  return t;
}

// Never throws: any failure means no coaching.
export async function writeCoaching(
  client: ChatClient,
  model: string,
  human: CoachingHuman,
  ai: GameResult,
  signal?: AbortSignal,
  timeoutMs = COACHING_TIMEOUT_MS,
): Promise<{ text: string | null; usage?: Usage }> {
  const timeout = AbortSignal.timeout(timeoutMs);
  // Also raced, in case the client doesn't watch the signal.
  const timedOut = new Promise<never>((_, reject) => timeout.addEventListener("abort", () => reject(timeout.reason)));
  try {
    const call = client.chat(
      {
        model,
        reasoningEffort: "low",
        messages: [
          { role: "system", content: COACHING_SYSTEM },
          { role: "user", content: coachingRequest(human, ai) },
        ],
      },
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
    const res = await Promise.race([call, timedOut]);
    return { text: cleanCoaching(res.message.content), usage: res.usage };
  } catch (e) {
    console.warn("no coaching:", (e as Error).message);
    return { text: null };
  }
}
