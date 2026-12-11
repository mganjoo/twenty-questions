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
  return won ? Math.max(0, 1 - 0.02 * Math.max(turns - 5, 0)) : 0;
}

export function penalizedTurns(outcome: "won" | "lost" | "forfeit" | "error", turnsUsed: number, maxTurns = MAX_TURNS): number {
  return outcome === "won" ? turnsUsed : maxTurns + 1;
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

const LEXICOGRAPHIC_PATTERNS: readonly RegExp[] = [
  // Alphabetical order or alphabet halves/ranges
  /\balphabet(?:ical(?:ly)?)?\b/i,
  // Letter ranges like "from A to M", "between A and L", "A-M", "A–L"
  /\b(?:between|from)\s+['"`]?[A-Za-z]['"`]?\s+(?:and|to|through)\s+['"`]?[A-Za-z]['"`]?(?=[\s,?.!)]|$)/i,
  /\b(?:letters?|starts?|begins?|comes?|falls?)\b[^?.!]{0,50}\b['"`]?[A-Z]['"`]?\s*[-–—]\s*['"`]?[A-Z]['"`]?(?=[\s,?.!)]|$)/,
  /\b(?:comes?|falls?|appears?|ranks?)\s+(?:before|after)\s+['"`]?[A-Z]['"`]?(?=[\s,?.!)]|$)/,
  // Starting, ending, containing, or counting letters, vowels, or consonants
  /\b(?:first|last|initial|starting|ending|second|third|silent)\s+letter\b/i,
  /\b(?:starts?|begins?|ends?)\s+with\s+(?:the\s+letter|a\s+letter|one\s+of\s+the\s+letters|a\s+vowel|a\s+consonant)\b/i,
  /\b(?:starts?|begins?|ends?)\s+with\s+(?:['"`][A-Za-z]['"`]|[A-Z](?=[,?.!)]|\s+or\b|$))/,
  /\b(?:contains?|includes?|has|have|with)\s+(?:the\s+letter|a\s+letter|double\s+letters?|(?:more|fewer|less)\s+than\s+\w+\s+letters?|\d+\s+(?:or\s+(?:more|fewer|less)\s+)?letters?)\b/i,
  /\b(?:number\s+of\s+letters|letter\s+count|how\s+many\s+letters)\b/i,
  // Syllables
  /\bsyllables?\b/i,
  // Word count of the subject's name or title
  /\b(?:word\s+count|number\s+of\s+words|how\s+many\s+words|(?:one|two|three|four|single|multiple|\d+)[-\s]word\s+(?:name|title|subject|term|answer)|(?:consist|made\s+up|composed)\s+of\s+(?:one|two|three|four|a\s+single|more\s+than\s+\w+|\d+)\s+words?|(?:more|fewer|less)\s+than\s+(?:one|two|three|four|\d+)\s+words?)\b/i,
  /\b(?:name|title|subject|it)\b[^?.!]{0,30}\b(?:a\s+single\s+word|one\s+word|two\s+words|multiple\s+words)\b/i,
  // Spelling
  /\b(?:spelled|spelling)\s+with\b/i,
];

/**
 * Flags questions about the lexicographic properties of the subject's name
 * (letters, syllables, word count, or alphabetical order).
 */
export function isLexicographicQuestion(question: string): boolean {
  return LEXICOGRAPHIC_PATTERNS.some((re) => re.test(question));
}
