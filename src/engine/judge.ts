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
  readonly usage: Usage = emptyUsage();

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

export async function classifyCategory(
  jev: JevClient,
  title: string,
  summary: string,
): Promise<{ category: Category | null; confidence: number; usage: Usage }> {
  const criteria: Record<string, string> = Object.fromEntries(CATEGORIES.map((c) => [c, ""]));
  criteria.unsupported = "None of the other categories fits well.";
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
