import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { ARTICLES_DIR as EVALS_ARTICLES_DIR, buildAnswererSnapshot } from "../../../evals/lib";
import { LlmAnswerer } from "../../engine/answerer";
import type { ChatClient, ReasoningEffort } from "../../engine/chat";
import type { Answer } from "../../engine/rules";
import type { Usage } from "../../engine/types";
import { paths } from "../config";
import { ANSWERER_EVAL_ROOT, type AnswererEvalCase, type AnswererTier, type ArticleSource, answererEvalPaths } from "./types";

export function loadCases(run: string, rootDir = ANSWERER_EVAL_ROOT): AnswererEvalCase[] {
  const file = answererEvalPaths(rootDir).cases(run);
  if (!existsSync(file)) {
    throw new Error(`no cases.json for run "${run}" at ${file} — run "bench answerer cluster --run ${run}" first`);
  }
  return JSON.parse(readFileSync(file, "utf8")) as AnswererEvalCase[];
}

export interface ArticleDirOptions {
  privateArticlesDir?: string;
  evalsArticlesDir?: string;
  cache?: Map<string, string>;
}

export function resolveArticlePath(
  article: string,
  articleSource: ArticleSource,
  opts: Omit<ArticleDirOptions, "cache"> = {},
): string {
  if (!article || article.includes("/") || article.includes("\\") || article.includes("..")) {
    throw new Error(`invalid article filename "${article}" (must be a plain filename)`);
  }
  const dir =
    articleSource === "evals"
      ? (opts.evalsArticlesDir ?? EVALS_ARTICLES_DIR)
      : (opts.privateArticlesDir ?? paths.articles(true));
  const primary = join(dir, article);
  if (articleSource !== "private" || existsSync(primary)) {
    return primary;
  }
  // Fall back to archived season snapshots (e.g. private/season-3/articles/<article>)
  // when a target was rotated out of the active season's private/articles directory.
  const parentDir = dirname(dir);
  if (existsSync(parentDir)) {
    const seasonDirs = readdirSync(parentDir)
      .map((name) => {
        const m = /^season-(\d+)$/.exec(name);
        return m ? { name, num: Number(m[1]) } : null;
      })
      .filter((entry): entry is { name: string; num: number } => entry !== null)
      .sort((a, b) => b.num - a.num);
    for (const s of seasonDirs) {
      const candidate = join(parentDir, s.name, "articles", article);
      if (existsSync(candidate)) return candidate;
    }
  }
  return primary;
}

export function loadCaseArticle(
  evalCase: Pick<AnswererEvalCase, "id" | "article" | "articleSource">,
  opts: ArticleDirOptions = {},
): string {
  const cacheKey = `${evalCase.articleSource}:${evalCase.article}`;
  const cached = opts.cache?.get(cacheKey);
  if (cached !== undefined) return cached;

  const filePath = resolveArticlePath(evalCase.article, evalCase.articleSource, opts);
  if (!existsSync(filePath)) {
    throw new Error(
      `missing article "${evalCase.article}" (source: ${evalCase.articleSource}) at ${filePath} for case "${evalCase.id}"`,
    );
  }
  const text = readFileSync(filePath, "utf8");
  opts.cache?.set(cacheKey, text);
  return text;
}

export interface AnswererTurnEvaluation {
  answer: Answer;
  reason: string;
  cited: number[];
  citedUnseen: number[];
  commands: number;
  durationMs: number;
  usage: Usage;
}

/**
 * Evaluates a single Turn-N answerer case via `LlmAnswerer` with `keepHistory = true`,
 * injecting prior `{ q, a }` history via `buildAnswererSnapshot` (never leaking private reasoning).
 */
export async function evaluateAnswererCase(opts: {
  chat: ChatClient;
  model: string;
  effort?: ReasoningEffort;
  tier?: AnswererTier;
  evalCase: Pick<AnswererEvalCase, "target" | "history" | "question">;
  article: string;
  signal?: AbortSignal;
}): Promise<AnswererTurnEvaluation> {
  const answerer = new LlmAnswerer(opts.chat, opts.model, opts.evalCase.target, opts.article, true, opts.signal, {
    effort: opts.effort,
    tier: opts.tier,
  });
  if (opts.evalCase.history.length > 0) {
    // Strip to strict `{ q, a }` turns so no private reasoning can ever leak into restored history.
    const cleanHistory = opts.evalCase.history.map(({ q, a }) => ({ q, a }));
    answerer.restore(buildAnswererSnapshot(cleanHistory));
  }

  const started = Date.now();
  const ans = await answerer.answer(opts.evalCase.question);
  const durationMs = Date.now() - started;

  return {
    answer: ans.answer,
    reason: ans.reason,
    cited: ans.cited,
    citedUnseen: ans.citedUnseen,
    commands: ans.commands.length,
    durationMs,
    usage: structuredClone(answerer.usage),
  };
}
