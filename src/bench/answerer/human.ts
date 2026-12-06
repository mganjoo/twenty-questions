import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ARTICLES_DIR as EVALS_ARTICLES_DIR, SNAPSHOTS_PATH, loadSnapshots, validateSnapshots } from "../../../evals/lib";
import { ANSWERS, type Answer } from "../../engine/rules";
import { CATEGORIES, type Category, type GameResult } from "../../engine/types";
import { paths } from "../config";
import { computeDisagreement } from "./cluster";
import { emptyAnswerCounts, normalizeQuestionText } from "./extract";
import { type AnswererEvalCase, type ArticleSource, type HistoryTurn, slugify } from "./types";

const VALID_ANSWERS = new Set<string>(ANSWERS);
const VALID_CATEGORIES = new Set<string>(CATEGORIES);

const isAnswer = (v: unknown): v is Answer => typeof v === "string" && VALID_ANSWERS.has(v);
const isCategory = (v: unknown): v is Category => typeof v === "string" && VALID_CATEGORIES.has(v);

export interface HumanCandidate {
  evalCase: AnswererEvalCase;
  /** Higher score = stronger human shorthand / invalid / edge-case signal. */
  priority: number;
  /** True for curated `evals/snapshots.json` cases (prioritized ahead of raw D1 exports). */
  fromSnapshots: boolean;
  dedupeKey: string;
}

/**
 * Loads answerer-applicable cases from `evals/snapshots.json` into bucket 6 (`human_shorthand_invalid`).
 * Skips guess-win cases (`expect` containing `"correct"`), strips any private `reason` from `history`,
 * and preserves verified gold `expect` labels for downstream `label`.
 */
export function loadEvalSnapshotCandidates(
  opts: { snapshotsPath?: string; articlesDir?: string } = {},
): HumanCandidate[] {
  const snapshotsPath = opts.snapshotsPath ?? SNAPSHOTS_PATH;
  const articlesDir = opts.articlesDir ?? EVALS_ARTICLES_DIR;
  if (!existsSync(snapshotsPath)) return [];

  const cases = validateSnapshots(loadSnapshots(snapshotsPath), articlesDir);
  const out: HumanCandidate[] = [];

  for (const sc of cases) {
    // Only include cases meant for the answerer (exclude guess-judging win snapshots expecting "correct").
    if (!sc.expect.every(isAnswer)) continue;

    const targetId = sc.article.replace(/\.md$/i, "");
    const history: HistoryTurn[] = sc.history.map(({ q, a }) => ({ q, a }));
    const evalCase: AnswererEvalCase = {
      id: `human__evals__${sc.id}`,
      target: {
        id: targetId,
        title: sc.target.title,
        category: sc.target.category,
      },
      article: sc.article,
      articleSource: "evals",
      bucket: "human_shorthand_invalid",
      history,
      question: sc.input,
      source: {
        run: "evals-snapshots",
        gameId: sc.id,
        turn: history.length + 1,
        disagreement: "none",
        notSureRate: 0,
      },
      expect: [...sc.expect],
    };

    out.push({
      evalCase,
      priority: 100,
      fromSnapshots: true,
      dedupeKey: `${targetId}\0${normalizeQuestionText(sc.input)}`,
    });
  }

  return out;
}

const OPEN_ENDED_START = /^(?:what|who|where|when|why|how|which)\b/i;

/**
 * Scores a human-mode turn for how strongly it exercises shorthand, bare words/traits,
 * typos, gibberish, or invalid/open-ended questions.
 */
export function humanShorthandScore(question: string, answer: Answer): number {
  const trimmed = question.trim();
  const words = trimmed.split(/\s+/).filter(Boolean);
  let score = 0;

  if (answer === "invalid_question") score += 50;
  else if (answer === "not_sure") score += 20;

  const hasQuestionMark = trimmed.endsWith("?");
  if (!hasQuestionMark) score += 15;
  if (words.length <= 2) score += 25;
  else if (words.length <= 4) score += 12;

  if (OPEN_ENDED_START.test(trimmed)) score += 15;
  // Unusually short token or gibberish-like consonant run.
  if (trimmed.length <= 4 || /[bcdfghjklmnpqrstvwxz]{5,}/i.test(trimmed)) score += 15;

  return score;
}

function resolveLocalArticle(
  targetId: string,
  title: string,
  opts: { privateArticlesDir: string; evalsArticlesDir: string; explicitArticle?: string; explicitSource?: ArticleSource },
): { article: string; articleSource: ArticleSource } | null {
  if (opts.explicitArticle && opts.explicitSource) {
    const dir = opts.explicitSource === "evals" ? opts.evalsArticlesDir : opts.privateArticlesDir;
    if (existsSync(join(dir, opts.explicitArticle))) {
      return { article: opts.explicitArticle, articleSource: opts.explicitSource };
    }
  }

  const candidateIds = [...new Set([targetId, slugify(title)].filter(Boolean))];
  for (const id of candidateIds) {
    const file = `${id}.md`;
    if (existsSync(join(opts.privateArticlesDir, file))) {
      return { article: file, articleSource: "private" };
    }
  }
  for (const id of candidateIds) {
    const file = `${id}.md`;
    if (existsSync(join(opts.evalsArticlesDir, file))) {
      return { article: file, articleSource: "evals" };
    }
  }
  return null;
}

function unwrapExportRows(raw: unknown): unknown[] {
  if (Array.isArray(raw)) {
    // Handle Wrangler / `cf d1` JSON output: `[{ results: [...] }]`
    if (raw.length > 0 && raw.every((item) => typeof item === "object" && item !== null && Array.isArray((item as { results?: unknown }).results))) {
      return raw.flatMap((item) => (item as { results: unknown[] }).results);
    }
    return raw;
  }
  if (typeof raw === "object" && raw !== null && Array.isArray((raw as { results?: unknown }).results)) {
    return (raw as { results: unknown[] }).results;
  }
  throw new Error("human export JSON must be an array of games/rows or a D1 { results: [...] } object");
}

function parseGameFromRow(row: unknown): GameResult | null {
  if (typeof row !== "object" || row === null) return null;
  const rec = row as Record<string, unknown>;
  if (typeof rec.result_json === "string") {
    try {
      const parsed = JSON.parse(rec.result_json) as GameResult;
      if (parsed && Array.isArray(parsed.events) && parsed.target) {
        return parsed;
      }
    } catch {
      return null;
    }
  }
  if (Array.isArray(rec.events) && typeof rec.target === "object" && rec.target !== null) {
    return rec as unknown as GameResult;
  }
  return null;
}

export interface HumanExportLoadResult {
  candidates: HumanCandidate[];
  gamesRead: number;
  skippedMissingArticle: number;
}

/**
 * Loads human shorthand/invalid question turns from a prod D1 `games` JSON export.
 * Supports D1 `GameRow[]` (`result_json`), `cf d1` `{ results: [...] }` wrappers, or raw `GameResult[]`.
 * Deduplicates by `(targetId, normalizedQuestion)` and strictly strips answerer reasoning from `history`.
 */
export function loadHumanExportCandidates(
  exportPath: string,
  opts: {
    privateArticlesDir?: string;
    evalsArticlesDir?: string;
    existingDedupeKeys?: ReadonlySet<string>;
  } = {},
): HumanExportLoadResult {
  if (!existsSync(exportPath)) {
    throw new Error(`--human-export file not found at ${exportPath}`);
  }
  const privateArticlesDir = opts.privateArticlesDir ?? paths.articles(true);
  const evalsArticlesDir = opts.evalsArticlesDir ?? EVALS_ARTICLES_DIR;

  const raw = JSON.parse(readFileSync(exportPath, "utf8")) as unknown;
  const rows = unwrapExportRows(raw);

  interface ExportTurnGroup {
    dedupeKey: string;
    targetId: string;
    title: string;
    category: Category;
    article: string;
    articleSource: ArticleSource;
    answerCounts: Record<Answer, number>;
    bestTurn: {
      gameId: string;
      turn: number;
      question: string;
      answer: Answer;
      history: HistoryTurn[];
      score: number;
    };
    totalTurns: number;
  }

  const groups = new Map<string, ExportTurnGroup>();
  let gamesRead = 0;
  let skippedMissingArticle = 0;

  for (const row of rows) {
    const game = parseGameFromRow(row);
    if (!game) continue;
    gamesRead++;
    if (game.outcome === "error") continue;
    // Skip accidental AI guesser rows if a full D1 `games` export was provided.
    if (typeof game.guesser === "string" && game.guesser.includes("/")) continue;
    if (!game.target || !isCategory(game.target.category)) continue;

    const targetId = game.target.id || slugify(game.target.title);
    const resolved = resolveLocalArticle(targetId, game.target.title, {
      privateArticlesDir,
      evalsArticlesDir,
    });
    if (!resolved) {
      skippedMissingArticle++;
      continue;
    }

    const priorHistory: HistoryTurn[] = [];
    for (const ev of game.events) {
      if (ev.type !== "question") continue;
      const norm = normalizeQuestionText(ev.question);
      if (norm && isAnswer(ev.answer)) {
        const dedupeKey = `${targetId}\0${norm}`;
        if (!opts.existingDedupeKeys?.has(dedupeKey)) {
          const score = humanShorthandScore(ev.question, ev.answer);
          const candidateTurn = {
            gameId: game.id,
            turn: ev.turn,
            question: ev.question.trim(),
            answer: ev.answer,
            history: priorHistory.map(({ q, a }) => ({ q, a })),
            score,
          };
          const existing = groups.get(dedupeKey);
          if (!existing) {
            const answerCounts = emptyAnswerCounts();
            answerCounts[ev.answer]++;
            groups.set(dedupeKey, {
              dedupeKey,
              targetId,
              title: game.target.title,
              category: game.target.category,
              article: resolved.article,
              articleSource: resolved.articleSource,
              answerCounts,
              bestTurn: candidateTurn,
              totalTurns: 1,
            });
          } else {
            existing.answerCounts[ev.answer]++;
            existing.totalTurns++;
            if (
              candidateTurn.score > existing.bestTurn.score ||
              (candidateTurn.score === existing.bestTurn.score && candidateTurn.turn > existing.bestTurn.turn) ||
              (candidateTurn.score === existing.bestTurn.score &&
                candidateTurn.turn === existing.bestTurn.turn &&
                candidateTurn.gameId < existing.bestTurn.gameId)
            ) {
              existing.bestTurn = candidateTurn;
            }
          }
        }
      }
      if (isAnswer(ev.answer)) {
        priorHistory.push({ q: ev.question, a: ev.answer });
      }
    }
  }

  const candidates: HumanCandidate[] = [...groups.values()]
    .sort((a, b) => a.dedupeKey.localeCompare(b.dedupeKey))
    .map((g, idx) => {
      const disagreement = computeDisagreement(g.answerCounts);
      const notSureRate = g.totalTurns > 0 ? g.answerCounts.not_sure / g.totalTurns : 0;
      const disagreementBonus = disagreement === "hard" ? 40 : disagreement === "soft" ? 20 : 0;
      return {
        evalCase: {
          id: `human__export__${g.targetId}__${String(idx + 1).padStart(3, "0")}`,
          target: {
            id: g.targetId,
            title: g.title,
            category: g.category,
          },
          article: g.article,
          articleSource: g.articleSource,
          bucket: "human_shorthand_invalid",
          history: g.bestTurn.history,
          question: g.bestTurn.question,
          source: {
            run: "human-export",
            gameId: g.bestTurn.gameId,
            turn: g.bestTurn.turn,
            disagreement,
            notSureRate,
          },
        },
        priority: g.bestTurn.score + disagreementBonus,
        fromSnapshots: false,
        dedupeKey: g.dedupeKey,
      };
    });

  return { candidates, gamesRead, skippedMissingArticle };
}
