import { NOTE_MODEL } from "./models";
import type { ChatClient } from "./openrouter";
import { ANSWER_TEXT, type Answer } from "./rules";
import type { Usage } from "./types";

// A short line from the article shown behind ⓘ next to an answer on the site.
// A separate cheap model writes it from the answerer's reason, so the answerer
// (which is being benchmarked) is never asked to be interesting.

export const NOTE_TIMEOUT_MS = 8_000;
export const MAX_NOTE_CHARS = 100;

export interface NoteInput {
  question: string;
  answer: Answer;
  reason: string;
  // Notes already shown in this game, so it doesn't repeat them.
  prior: string[];
}

export const stripCites = (s: string) =>
  s
    .replace(/\s*\[L\d+[^\]]*\]/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();

export const NOTE_SYSTEM = `You help viewers of a game of 20 Questions. One model asks yes/no questions about a secret Wikipedia subject; another answers from the article and explains why.

Given a question, its answer, and the answerer's explanation, write one short line with a fact from the explanation that a viewer wouldn't get from the yes/no alone.
- At most 12 words. It doesn't need to be a full sentence.
- Don't start with the subject's name.
- Never restate the question or the answer.
- Reply with nothing at all if there's no such fact, or if it repeats one of the earlier notes.`;

export function noteRequest(i: NoteInput): string {
  const prior = i.prior.length ? i.prior.map((n) => `- ${n}`).join("\n") : "(none)";
  return `Question: ${i.question}
Answer: ${ANSWER_TEXT[i.answer]}
Explanation: ${stripCites(i.reason)}

Earlier notes:
${prior}`;
}

// Cleans the model's reply: one line or nothing.
export function cleanNote(text: string | null | undefined): string | null {
  const t = (text ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["“]|["”]$/g, "")
    .trim();
  if (!t || t.length > MAX_NOTE_CHARS || /^(none|n\/a|nothing)\.?$/i.test(t)) return null;
  return t;
}

// Never throws: any failure means no note.
export async function writeNote(client: ChatClient, i: NoteInput, signal?: AbortSignal, timeoutMs = NOTE_TIMEOUT_MS): Promise<{ text: string | null; usage?: Usage }> {
  if (!stripCites(i.reason)) return { text: null };
  const timeout = AbortSignal.timeout(timeoutMs);
  // Also raced, in case the client doesn't watch the signal.
  const timedOut = new Promise<never>((_, reject) => timeout.addEventListener("abort", () => reject(timeout.reason)));
  try {
    const call = client.chat(
      {
        model: NOTE_MODEL,
        messages: [
          { role: "system", content: NOTE_SYSTEM },
          { role: "user", content: noteRequest(i) },
        ],
        // Standard tier: flex can be slower than the timeout.
        provider: { order: ["google-ai-studio"], allow_fallbacks: true },
      },
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
    const res = await Promise.race([call, timedOut]);
    return { text: cleanNote(res.message.content), usage: res.usage };
  } catch (e) {
    console.warn("no article note:", (e as Error).message);
    return { text: null };
  }
}
