export const MAX_TURNS = 20;
export const MAX_ANSWER_TRIES = 4;
export const MAX_NUDGES = 3;
export const JUDGE_THRESHOLD = 0.8;

export const ANSWERS = ["yes", "no", "maybe", "i_dont_know", "invalid_question"] as const;
export type Answer = (typeof ANSWERS)[number];

export const ANSWER_TEXT: Record<Answer, string> = {
  yes: "Yes",
  no: "No",
  maybe: "Maybe",
  i_dont_know: "I don't know",
  invalid_question: "Invalid question",
};

const ANSWER_KEYS: Record<string, Answer> = {
  yes: "yes",
  no: "no",
  maybe: "maybe",
  idontknow: "i_dont_know",
  idonotknow: "i_dont_know",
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

export function parseCitations(reason: string): number[] {
  const lines = new Set<number>();
  for (const m of reason.matchAll(/L(\d+)(?:\s*[-–]\s*L?(\d+))?/g)) {
    const lo = Number(m[1]);
    const hi = Math.min(Number(m[2] ?? m[1]), lo + 200);
    for (let n = lo; n <= hi; n++) lines.add(n);
  }
  return [...lines].sort((a, b) => a - b);
}
