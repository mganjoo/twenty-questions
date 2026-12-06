import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Answer } from "../../engine/rules";
import type { GameResult } from "../../engine/types";
import { firstParagraph } from "../../engine/wiki";
import { SEASON, paths } from "../config";
import type {
  EvalTargetRef,
  ExtractedTurn,
  HistoryTurn,
  NormalizedQuestionGroup,
  TargetQuestionSet,
} from "./types";

export function emptyAnswerCounts(): Record<Answer, number> {
  return { yes: 0, no: 0, not_sure: 0, invalid_question: 0 };
}

/**
 * Exact local normalization for question deduplication:
 * normalize smart quotes, lowercase, trim, collapse whitespace, strip trailing punctuation.
 */
export function normalizeQuestionText(question: string): string {
  return question
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[?.!,:;]+$/g, "")
    .trim();
}

export function fingerprintNormalizedQuestions(normalized: readonly string[]): string {
  const hash = createHash("sha256");
  for (const q of normalized) {
    hash.update(q);
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

export function loadSourceRunGames(
  runName: string,
  opts: { resultsRoot?: string; season?: string } = {},
): GameResult[] {
  const dir = opts.resultsRoot
    ? join(opts.resultsRoot, runName)
    : paths.results(true, runName, opts.season ?? SEASON);
  if (!existsSync(dir)) {
    throw new Error(`source run "${runName}" not found at ${dir}`);
  }
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  return files.map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as GameResult);
}

export function defaultReadPrivateArticleSummary(targetId: string, privateArticlesDir = paths.articles(true)): string {
  const file = join(privateArticlesDir, `${targetId}.md`);
  if (!existsSync(file)) return "";
  return firstParagraph(readFileSync(file, "utf8"));
}

export interface ExtractionResult {
  targets: TargetQuestionSet[];
  stats: {
    gamesRead: number;
    errorGamesSkipped: number;
    turnsExtracted: number;
    normalizedQuestions: number;
  };
}

function pickCanonicalText(turns: readonly ExtractedTurn[]): string {
  const counts = new Map<string, number>();
  for (const t of turns) {
    const text = t.question.trim();
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
}

/**
 * Extracts all `question` events from non-error games across source runs, grouped by `target.id`
 * and locally deduplicated by exact normalized question text.
 * History strictly preserves ONLY prior `{ q, a }` turns (never private answerer reasoning or citations).
 */
export function extractTargetQuestionSets(
  sourceRuns: ReadonlyArray<{ run: string; games: readonly GameResult[] }>,
  opts: { readArticleSummary?: (targetId: string) => string } = {},
): ExtractionResult {
  let gamesRead = 0;
  let errorGamesSkipped = 0;
  let turnsExtracted = 0;

  const byTarget = new Map<string, { target: EvalTargetRef; turns: ExtractedTurn[] }>();

  for (const { run, games } of sourceRuns) {
    for (const game of games) {
      gamesRead++;
      if (game.outcome === "error") {
        errorGamesSkipped++;
        continue;
      }

      const targetRef: EvalTargetRef = {
        id: game.target.id,
        title: game.target.title,
        category: game.target.category,
      };
      const priorHistory: HistoryTurn[] = [];

      for (const ev of game.events) {
        if (ev.type !== "question") continue;
        const normalized = normalizeQuestionText(ev.question);
        if (normalized) {
          const turn: ExtractedTurn = {
            run,
            gameId: game.id,
            turn: ev.turn,
            question: ev.question.trim(),
            answer: ev.answer,
            // Strictly copy only `{ q, a }` from prior turns (prod-parity: no reason/citations).
            history: priorHistory.map(({ q, a }) => ({ q, a })),
            target: targetRef,
            article: `${targetRef.id}.md`,
            articleSource: "private",
          };
          let bucket = byTarget.get(targetRef.id);
          if (!bucket) {
            bucket = { target: targetRef, turns: [] };
            byTarget.set(targetRef.id, bucket);
          }
          bucket.turns.push(turn);
          turnsExtracted++;
        }
        priorHistory.push({ q: ev.question, a: ev.answer });
      }
    }
  }

  let normalizedQuestions = 0;
  const targets: TargetQuestionSet[] = [];
  const sortedTargetIds = [...byTarget.keys()].sort();

  for (const targetId of sortedTargetIds) {
    const entry = byTarget.get(targetId)!;
    const byNorm = new Map<string, ExtractedTurn[]>();
    for (const turn of entry.turns) {
      const norm = normalizeQuestionText(turn.question);
      const list = byNorm.get(norm);
      if (list) list.push(turn);
      else byNorm.set(norm, [turn]);
    }

    const sortedNorms = [...byNorm.keys()].sort();
    const groups: NormalizedQuestionGroup[] = sortedNorms.map((normalized, idx) => {
      const turns = byNorm.get(normalized)!;
      const answerCounts = emptyAnswerCounts();
      for (const t of turns) {
        answerCounts[t.answer]++;
      }
      return {
        id: idx + 1,
        normalized,
        canonical: pickCanonicalText(turns),
        answerCounts,
        turns,
      };
    });

    normalizedQuestions += groups.length;
    targets.push({
      target: entry.target,
      article: `${entry.target.id}.md`,
      articleSource: "private",
      summary: opts.readArticleSummary ? opts.readArticleSummary(entry.target.id) : "",
      groups,
      fingerprint: fingerprintNormalizedQuestions(sortedNorms),
    });
  }

  return {
    targets,
    stats: {
      gamesRead,
      errorGamesSkipped,
      turnsExtracted,
      normalizedQuestions,
    },
  };
}
