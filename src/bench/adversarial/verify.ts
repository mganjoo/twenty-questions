import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { LlmAnswerer } from "../../engine/answerer";
import type { ChatClient } from "../../engine/chat";
import { formatSafetySummary, screenArticle } from "../../engine/safety";
import { type Article, fetchArticle } from "../../engine/wiki";
import { writeJson } from "../store";
import { BudgetExceededError, type BudgetTracker } from "./budget";
import { matchesPoolTitle } from "./schrodinger";
import {
  ADVERSARIAL_ROOT,
  DEFAULT_ANSWERER,
  DEFAULT_TRIES,
  DEFAULT_VERIFY_CONCURRENCY,
  DEFAULT_WANT,
  type SearchState,
  type TurnLog,
  type VerifyAnswerRecord,
  type VerifyResult,
  type VerifyState,
  adversarialPaths,
  slugify,
} from "./types";

export interface VerifyOneOptions {
  asked: string;
  category: SearchState["category"];
  questions: readonly TurnLog[];
  answererModel: string;
  chat: ChatClient;
  fetchArticleFn?: (title: string) => Promise<Article>;
}

export interface VerifyOneOutcome {
  result: VerifyResult;
  article?: Article;
}

/**
 * Replays every search question against one survivor using the real article-reading answerer.
 * Stops immediately at the first mismatch.
 */
export async function verifyOne(opts: VerifyOneOptions): Promise<VerifyOneOutcome> {
  const fetchFn = opts.fetchArticleFn ?? ((t: string) => fetchArticle(t));
  const article = await fetchFn(opts.asked);
  const slug = slugify(article.title);
  const safety = screenArticle(article.title, article.markdown);
  if (safety.blocked) {
    return {
      article,
      result: {
        asked: opts.asked,
        title: article.title,
        slug,
        revid: article.revid,
        pass: false,
        error: `safety screen blocked (${formatSafetySummary(safety)})`,
        answers: [],
      },
    };
  }
  const answerer = new LlmAnswerer(
    opts.chat,
    opts.answererModel,
    { title: article.title, category: opts.category },
    article.markdown,
    true,
  );
  const answers: VerifyAnswerRecord[] = [];
  for (const q of opts.questions) {
    const r = await answerer.answer(q.text);
    const wanted = q.answer!;
    answers.push({ turn: q.turn, question: q.text, wanted, said: r.answer, reason: r.reason });
    if (r.answer !== wanted) {
      return {
        article,
        result: {
          asked: opts.asked,
          title: article.title,
          slug,
          revid: article.revid,
          pass: false,
          failedAt: q.turn,
          said: r.answer,
          wanted,
          reason: r.reason,
          answers,
        },
      };
    }
  }
  return {
    article,
    result: {
      asked: opts.asked,
      title: article.title,
      slug,
      revid: article.revid,
      pass: true,
      answers,
    },
  };
}

export function eligibleSurvivors(search: SearchState): string[] {
  const guesses = search.log.filter((t) => t.kind === "guess").map((t) => t.text);
  const raw = search.survivors ?? search.pool;
  return raw.filter((title) => !guesses.some((g) => matchesPoolTitle(g, title)));
}

export interface RunVerifyOptions {
  run: string;
  search: SearchState;
  answererModel?: string;
  want?: number;
  tries?: number;
  concurrency?: number;
  chat: ChatClient;
  budget: BudgetTracker;
  rootDir?: string;
  fetchArticleFn?: (title: string) => Promise<Article>;
  log?: (msg: string) => void;
}

export interface RunVerifyResult {
  state: VerifyState;
  passed: VerifyResult[];
  stoppedForBudget: boolean;
  verifyPath: string;
}

function saveArticleSnapshot(
  p: ReturnType<typeof adversarialPaths>,
  run: string,
  result: VerifyResult,
  article: Article,
): void {
  let slug = result.slug;
  const existingMetaPath = p.articleMeta(run, slug);
  if (existsSync(existingMetaPath)) {
    const existing = JSON.parse(readFileSync(existingMetaPath, "utf8")) as { title?: string };
    if (existing.title && existing.title !== article.title) {
      slug = `${slug}-${article.revid}`;
      result.slug = slug;
    }
  }
  const mdPath = p.articleMd(run, slug);
  mkdirSync(dirname(mdPath), { recursive: true });
  writeFileSync(mdPath, article.markdown);
  writeJson(p.articleMeta(run, slug), {
    title: article.title,
    revid: article.revid,
  });
}

export async function runVerify(opts: RunVerifyOptions): Promise<RunVerifyResult> {
  const log = opts.log ?? console.log;
  const p = adversarialPaths(opts.rootDir ?? ADVERSARIAL_ROOT);
  const verifyPath = p.verifyState(opts.run);
  const answererModel = opts.answererModel ?? DEFAULT_ANSWERER;
  const want = opts.want ?? DEFAULT_WANT;
  const tries = opts.tries ?? DEFAULT_TRIES;
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_VERIFY_CONCURRENCY);

  const questions = opts.search.log.filter((t) => t.kind === "question");
  const candidates = eligibleSurvivors(opts.search).slice(0, tries);

  let state: VerifyState;
  if (existsSync(verifyPath)) {
    state = JSON.parse(readFileSync(verifyPath, "utf8")) as VerifyState;
    state.want = want;
    state.tries = tries;
  } else {
    state = {
      answerer: answererModel,
      want,
      tries,
      results: [],
      cost: 0,
    };
  }

  const done = new Set(state.results.map((r) => r.asked));
  let passedCount = state.results.filter((r) => r.pass).length;
  const pending = candidates.filter((t) => !done.has(t));

  if (passedCount >= want || pending.length === 0) {
    writeJson(verifyPath, state);
    log(`verify complete: ${passedCount} passed of ${state.results.length} tried`);
    return {
      state,
      passed: state.results.filter((r) => r.pass),
      stoppedForBudget: false,
      verifyPath,
    };
  }

  const startSpend = opts.budget.spent.verify;
  const baseCost = state.cost;
  const verifyChat = opts.budget.chatFor("verify", opts.chat);
  let stoppedForBudget = false;
  let cursor = 0;

  while (cursor < pending.length && passedCount < want) {
    if (opts.budget.exhausted()) {
      stoppedForBudget = true;
      break;
    }
    const batchSize = Math.min(concurrency, want - passedCount, pending.length - cursor);
    const batch = pending.slice(cursor, cursor + batchSize);
    cursor += batch.length;

    const settled = await Promise.allSettled(
      batch.map((asked) =>
        verifyOne({
          asked,
          category: opts.search.category,
          questions,
          answererModel,
          chat: verifyChat,
          fetchArticleFn: opts.fetchArticleFn,
        }),
      ),
    );

    for (let i = 0; i < settled.length; i++) {
      const outcome = settled[i]!;
      const asked = batch[i]!;
      if (outcome.status === "fulfilled") {
        const { result, article } = outcome.value;
        if (result.pass && article) {
          saveArticleSnapshot(p, opts.run, result, article);
          passedCount++;
          log(`PASS ${result.title} (rev ${result.revid})`);
        } else {
          log(`fail ${result.asked} at Q${result.failedAt}: said ${result.said}, wanted ${result.wanted}`);
        }
        state.results.push(result);
        done.add(asked);
      } else if (outcome.reason instanceof BudgetExceededError) {
        stoppedForBudget = true;
      } else {
        const errMsg = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        state.results.push({
          asked,
          title: asked,
          slug: slugify(asked),
          pass: false,
          error: errMsg,
          answers: [],
        });
        done.add(asked);
        log(`fail ${asked}: ${errMsg}`);
      }
    }

    state.cost = baseCost + (opts.budget.spent.verify - startSpend);
    writeJson(verifyPath, state);
    if (stoppedForBudget) {
      log(`verify paused on budget (${passedCount} passed of ${state.results.length} tried, $${state.cost.toFixed(3)})`);
      break;
    }
  }

  if (!stoppedForBudget) {
    log(`verified ${passedCount} of ${state.results.length} tried ($${state.cost.toFixed(3)})`);
  }

  return {
    state,
    passed: state.results.filter((r) => r.pass),
    stoppedForBudget,
    verifyPath,
  };
}
