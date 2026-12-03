export const MAX_TURNS = 20;
export const MAX_ANSWER_TRIES = 4;
export const MAX_NUDGES = 3;

// What the engine tells a model whose reply it couldn't use. The debug viewer
// spots these to mark rejected replies and nudges.
export const CORRECTION =
  "That reply isn't allowed. The first line must be exactly one of: Yes, No, Not sure, Invalid question. Put any explanation on the lines after it.";
export const NUDGE = "Please take your turn with ask_question or make_guess.";
export const MALFORMED_CALL = "Malformed tool call. Try again.";
export const JUDGE_THRESHOLD = 0.8;

export const ANSWERS = ["yes", "no", "not_sure", "invalid_question"] as const;
export type Answer = (typeof ANSWERS)[number];

export const ANSWER_TEXT: Record<Answer, string> = {
  yes: "Yes",
  no: "No",
  not_sure: "Not sure",
  invalid_question: "Invalid question",
};

const ANSWER_KEYS: Record<string, Answer> = {
  yes: "yes",
  no: "no",
  notsure: "not_sure",
  invalidquestion: "invalid_question",
};

const letters = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");

export function parseReply(text: string): { answer: Answer | null; reason: string } {
  const lines = text.split("\n").filter((l) => l.trim());
  const [first, ...rest] = lines;
  if (first === undefined) return { answer: null, reason: "" };
  return { answer: ANSWER_KEYS[letters(first)] ?? null, reason: rest.join("\n").trim() };
}

export function normalizeName(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\(.*?\)/g, "")
    .trim()
    .replace(/^(the|an|a)\s+/, "")
    .replace(/[^a-z0-9]/g, "");
}

export function combinedScore(won: boolean, turns: number): number {
  return won ? 1 - 0.02 * Math.max(turns - 5, 0) : 0;
}

export function penalizedTurns(outcome: "won" | "lost" | "forfeit" | "error", turnsUsed: number): number {
  return outcome === "won" ? turnsUsed : MAX_TURNS + 1;
}

export function parseCitations(reason: string): number[] {
  const lines = new Set<number>();
  for (const m of reason.matchAll(/L(\d+)(?:\s*[-–]\s*L?(\d+))?/g)) {
    const lo = Number(m[1]);
    const hi = Math.min(Number(m[2] ?? m[1]), lo + 200);
    for (let n = lo; n <= hi; n++) lines.add(n);
  }
  return [...lines].sort((a, b) => a - b);
}
