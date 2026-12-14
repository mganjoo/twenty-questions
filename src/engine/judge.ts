import { CATEGORIES, type Category, type GameEvent, type Target, type Usage, emptyUsage, addUsage } from "./types";
import { ANSWER_TEXT, JUDGE_THRESHOLD, normalizeName } from "./rules";
import type { JevClient, JevOptions } from "./jev";

export interface Verdict {
  correct: boolean;
  method: "alias" | "jev";
  probability?: number;
}

export interface Judge {
  judge(guess: string): Promise<Verdict>;
}

export function aliasMatch(guess: string, target: Pick<Target, "title" | "redirects">): boolean {
  const g = normalizeName(guess);
  if (!g) return false;
  return [target.title, ...target.redirects].some((n) => normalizeName(n) === g);
}

export class JevJudge implements Judge {
  usage: Usage = emptyUsage();

  constructor(
    private readonly jev: JevClient,
    private readonly target: Pick<Target, "title" | "redirects" | "category">,
    private readonly summary = "",
  ) {}

  async judge(guess: string): Promise<Verdict> {
    if (aliasMatch(guess, this.target)) return { correct: true, method: "alias" };
    const res = await this.jev.decide(
      { target: this.target.title, target_summary: this.summary, guess },
      {
        same: {
          type: "noul",
          instructions:
            "Does the guess name exactly the same thing as the target (the subject of the target's Wikipedia article)? Different spellings or names for it count. A broader class, a narrower sub-type, a related thing, a description, or a list of candidates does not.",
        },
      },
    );
    addUsage(this.usage, res.usage);
    const a = res.answers.same;
    const p = a?.type === "noul" ? a.noul : 0;
    return { correct: p >= JUDGE_THRESHOLD, method: "jev", probability: p };
  }
}

export const GUESS_THRESHOLD = 0.5;

const GUESS_WRAPPER = /^(?:is\s+it|is\s+this|are\s+you\s+thinking\s+of|could\s+it\s+be|my\s+guess\s+is|i\s+guess)\s+/i;
const QUESTION_OPENER = /^(?:was|were|did|does|do|has|have|can|would|should|will|who|what|where|when|why|how)\s+/i;
const RELATIONAL_AFTER_WRAPPER =
  /^(?:in|on|at|from|by|of|for|with|about|near|under|over|between|before|after|during|inside|outside|around|through|into|onto|part\s+of|made|located|built|written|painted|directed|created|born|set|based|related|similar|bigger|smaller|older|newer|taller|shorter|heavier|lighter|faster|slower|more|less)\b/i;

export interface NormalizedGuess {
  // Unwrapped/unquoted candidate string passed to Jev as `candidate_guess`.
  display: string;
  // Candidate with optional leading article (a/an/the) stripped for alias matching.
  candidate: string;
  // False for obvious relational/interrogative questions so fast-path never misfires.
  fastPathEligible: boolean;
}

export function normalizeGuessCandidate(raw: string): NormalizedGuess {
  const trimmed = raw.trim().replace(/[?.!]+$/g, "").trim();
  const hasWrapper = GUESS_WRAPPER.test(trimmed);
  const unwrapped = hasWrapper ? trimmed.replace(GUESS_WRAPPER, "").trim() : trimmed;
  const unquoted = unwrapped.replace(/^(["'“‘])(.*)\1$/, "$2").trim();
  const display = unquoted || trimmed;
  const candidate = display.replace(/^(?:the|an|a)\s+/i, "").trim();
  const relational = hasWrapper && RELATIONAL_AFTER_WRAPPER.test(display);
  const fastPathEligible = !!candidate && !QUESTION_OPENER.test(trimmed) && !relational;
  return { display, candidate, fastPathEligible };
}

export type HumanHistoryEntry =
  | { turn: number; question: string; answer: string }
  | { turn: number; guess: string; result: "correct" | "wrong" };

// Only the player-visible Q&A history (never private answerer reasoning or article quotes).
export function formatHumanHistory(events: readonly GameEvent[]): HumanHistoryEntry[] {
  const out: HumanHistoryEntry[] = [];
  for (const e of events) {
    if (e.type === "question") {
      out.push({ turn: e.turn, question: e.question, answer: ANSWER_TEXT[e.answer] });
    } else if (e.type === "guess") {
      out.push({ turn: e.turn, guess: e.guess, result: e.correct ? "correct" : "wrong" });
    }
  }
  return out;
}

export type HumanTurnEvaluation =
  | { kind: "question"; isGuessProbability: number; usage: Usage }
  | { kind: "guess"; guess: string; correct: boolean; method: "alias" | "jev"; probability?: number; isGuessProbability?: number; usage?: Usage };

// Routes and judges a single-box "You vs AI" human turn:
// 1. Fast path: non-relational alias/redirect match -> immediate GuessEvent win.
// 2. Otherwise one Jev decide() call evaluating BOTH `is_guess` and `same` with
//    target category, distinguishing themes, and prior Q&A history.
// `!is_guess` never wins even if `same` is high (e.g. "Is it in Paris?" for Paris).
export async function evaluateHumanTurn(
  jev: JevClient,
  target: Pick<Target, "title" | "redirects" | "category"> & { themes?: readonly string[] },
  summary: string,
  historyEvents: readonly GameEvent[],
  rawText: string,
  opts?: JevOptions,
): Promise<HumanTurnEvaluation> {
  const normalized = normalizeGuessCandidate(rawText);
  if (normalized.fastPathEligible && aliasMatch(normalized.candidate, target)) {
    return { kind: "guess", guess: normalized.display, correct: true, method: "alias" };
  }

  const res = await jev.decide(
    {
      game: "20 Questions",
      category: target.category,
      target: target.title,
      target_summary: summary,
      themes: [...(target.themes ?? [])],
      history: formatHumanHistory(historyEvents),
      player_input: rawText,
      candidate_guess: normalized.display,
    },
    {
      is_guess: {
        type: "noul",
        instructions:
          "In this 20 Questions game (category given in state), is `player_input` guessing a specific named candidate as the secret answer, rather than asking a yes/no question about an attribute, category, broader class, or relationship?",
        criteria: {
          true: "The player is naming a specific candidate entity as their guess for the secret, even with obvious typos, misspellings, transcription mistakes, or shorthand (e.g. 'Alexander', 'Is it Napoleon?', 'Eiffel Tower?', 'Is it a tiger?', 'Mona Lisa', 'Are you thinking of Nikola Tesla?').",
          false: "The player is asking about an attribute, property, broader class/category, or relationship (e.g. 'Is it a mammal?', 'Is it a city?', 'Is it in Paris?', 'Was it painted by Da Vinci?', 'Is it from Star Wars?', 'Is it made of chocolate?', 'Is it alive?', 'Is it a military leader?').",
        },
      },
      same: {
        type: "noul",
        instructions:
          "Assuming `player_input` is a guess (see `candidate_guess`), does it refer to the same thing as `target` (forgiving obvious typos, misspellings, transcription mistakes, or dropped leading articles), given the `category`, `target_summary`, distinguishing `themes`, and prior Q&A `history`?",
        criteria: {
          true: "The guess refers to `target`—including obvious typos, misspellings, phonetic or transcription mistakes, dropped leading articles ('the'/'a'), alternate spellings, common names, or redirects—or is a partial/shorthand name (even misspelled, like 'Alexander' for 'Alexander the Great' or 'Tesla' for 'Nikola Tesla') that unambiguously points to `target` given the `category` and prior Q&A `history`.",
          false: "The guess names a different entity, a broader class, a narrower sub-type, a description, a list of candidates, OR it is an ambiguous partial/shorthand name (like Turn 1 'Alexander' with empty or insufficient `history`) where the prior Q&A `history` has not yet established enough context to uniquely identify `target`.",
        },
      },
    },
    opts,
  );

  const usage = emptyUsage();
  addUsage(usage, res.usage);
  const isGuessAns = res.answers.is_guess;
  const isGuessP = isGuessAns?.type === "noul" ? isGuessAns.noul : 0;
  if (isGuessP < GUESS_THRESHOLD) {
    return { kind: "question", isGuessProbability: isGuessP, usage };
  }

  const sameAns = res.answers.same;
  const sameP = sameAns?.type === "noul" ? sameAns.noul : 0;
  return {
    kind: "guess",
    guess: normalized.display,
    correct: sameP >= JUDGE_THRESHOLD,
    method: "jev",
    probability: sameP,
    isGuessProbability: isGuessP,
    usage,
  };
}

export const INVALID_THRESHOLD = 0.8;

export async function checkQuestion(jev: JevClient, question: string): Promise<{ invalid: boolean; pInvalid: number; usage: Usage }> {
  const res = await jev.decide(
    { game: "20 Questions", question },
    {
      answerable: {
        type: "noul",
        instructions:
          "Can this question be answered with yes or no? Compound questions joined by 'or' or 'and' count as yes/no questions. Questions asking for open-ended information (which, what, when, how many) do not.",
      },
    },
  );
  const a = res.answers.answerable;
  const pInvalid = a?.type === "noul" ? 1 - a.noul : 0;
  const usage = emptyUsage();
  addUsage(usage, res.usage);
  return { invalid: pInvalid >= INVALID_THRESHOLD, pInvalid, usage };
}

/** What Jev is told each category means. */
export const CATEGORY_DEFINITIONS: Record<Category, string> = {
  animal: "A kind of animal, named the way people normally name it (tiger, moth, penguin). Not a breed, subspecies, or a particular individual animal.",
  "creative work": "A specific named book, film, TV series, painting, sculpture, album, song, play or video game.",
  "fictional character": "A character from fiction, mythology, folklore or games.",
  food: "A dish, food or drink, named the way people normally name it (pizza, kimchi, espresso). Not a brand, product or restaurant.",
  person: "A real person, living or dead.",
  place: "A country, city, natural landmark, or building or monument.",
};

export const categoryCriteria = (): Record<string, string> => ({
  ...Object.fromEntries(CATEGORIES.map((c) => [c, CATEGORY_DEFINITIONS[c]])),
  unsupported:
    "None of the other categories fits well. Also choose this for sub-kinds of an animal or food (breeds, cultivars, subspecies), brands, organisations, events, abstract ideas, and objects or inventions.",
});

export async function classifyMany(
  jev: JevClient,
  items: Array<{ title: string; description: string }>,
  onUsage?: (usage: Usage) => void | Promise<void>,
): Promise<Array<Category | null>> {
  if (!items.length) return [];
  const questions = Object.fromEntries(
    items.map((it, i) => [
      `item${i}`,
      {
        type: "choice" as const,
        instructions: `Which category does "${it.title}" (${it.description || "no description"}) belong to?`,
        criteria: categoryCriteria(),
      },
    ]),
  );
  const res = await jev.decide({ items }, questions);
  const usage = emptyUsage();
  addUsage(usage, res.usage);
  if (onUsage) await onUsage(usage);
  return items.map((_, i) => {
    const a = res.answers[`item${i}`];
    const c = a?.type === "choice" ? a.choice : "unsupported";
    return (CATEGORIES as readonly string[]).includes(c) ? (c as Category) : null;
  });
}

export async function classifyCategory(
  jev: JevClient,
  title: string,
  summary: string,
): Promise<{ category: Category | null; confidence: number; usage: Usage }> {
  const criteria = categoryCriteria();
  const res = await jev.decide(
    { title, summary },
    { category: { type: "choice", instructions: "Which category does the subject of this Wikipedia article belong to?", criteria } },
  );
  const a = res.answers.category;
  const choice = a?.type === "choice" ? a.choice : "unsupported";
  const confidence = a?.type === "choice" ? a.confidence : 0;
  const usage = emptyUsage();
  addUsage(usage, res.usage);
  return { category: (CATEGORIES as readonly string[]).includes(choice) ? (choice as Category) : null, confidence, usage };
}
