import { ANSWERS, ANSWER_TEXT, type Answer } from "./rules";
import type { JevClient } from "./jev";
import { addUsage, emptyUsage, type GameResult, type QuestionEvent } from "./types";

export interface AccuracyCheck {
  gameId: string;
  turn: number;
  question: string;
  answer: Answer;
  jevAnswer: Answer;
  jevConfidence: number;
  agrees: boolean;
}

export function seededSample<T>(items: T[], fraction: number, seed: number): T[] {
  let s = seed >>> 0;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
  return items.filter(() => rand() < fraction);
}

export async function checkAnswers(
  jev: JevClient,
  games: GameResult[],
  articles: Map<string, string>,
  fraction = 0.1,
  seed = 20,
) {
  const usage = emptyUsage();
  const picks = seededSample(
    games.flatMap((g) => g.events.filter((e): e is QuestionEvent => e.type === "question").map((e) => ({ g, e }))),
    fraction,
    seed,
  );
  const checks: AccuracyCheck[] = [];
  const criteria = Object.fromEntries(ANSWERS.map((a) => [a, ANSWER_TEXT[a]]));
  for (const { g, e } of picks) {
    const res = await jev.decide(
      { article: articles.get(g.target.id) ?? "", subject: g.target.title, question: e.question },
      {
        answer: {
          type: "choice",
          instructions:
            "In 20 Questions, the subject above is the secret answer. Using the article, what is the correct reply to the question? Use invalid_question only if it cannot be answered with yes or no. Read compound 'or' questions as true if any part is true.",
          criteria,
        },
      },
      { longContext: true },
    );
    addUsage(usage, res.usage);
    const a = res.answers.answer;
    if (a?.type !== "choice") continue;
    const jevAnswer = a.choice as Answer;
    checks.push({ gameId: g.id, turn: e.turn, question: e.question, answer: e.answer, jevAnswer, jevConfidence: a.confidence, agrees: jevAnswer === e.answer });
  }
  const disagreements = checks.filter((c) => !c.agrees).length;
  return { checks, errorRate: checks.length ? disagreements / checks.length : null, usage };
}
