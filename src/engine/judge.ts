import { CATEGORIES, type Category, type Target, type Usage, emptyUsage, addUsage } from "./types";
import { JUDGE_THRESHOLD, normalizeName } from "./rules";
import type { JevClient } from "./jev";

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
