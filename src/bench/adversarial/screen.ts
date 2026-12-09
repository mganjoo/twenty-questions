import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { LlmAnswerer } from "../../engine/answerer";
import type { ChatClient } from "../../engine/chat";
import { play } from "../../engine/game";
import { LlmGuesser } from "../../engine/guesser";
import type { JevClient } from "../../engine/jev";
import { JevJudge } from "../../engine/judge";
import { gameCost, parseGuesserSpec } from "../../engine/scoring";
import type { GameResult, Target } from "../../engine/types";
import { type Article, fetchArticle, fetchRedirects, firstParagraph } from "../../engine/wiki";
import { gameId, writeJson } from "../store";
import { BudgetExceededError, type BudgetTracker } from "./budget";
import {
  ADVERSARIAL_ROOT,
  DEFAULT_ANSWERER,
  DEFAULT_SCREEN_CONCURRENCY,
  DEFAULT_SCREEN_TRIALS,
  type CandidateSummary,
  type CandidatesReport,
  type ScreenGameSummary,
  type SearchState,
  type VerifyResult,
  type VerifyState,
  adversarialPaths,
  defaultScreenGuessers,
  sumPhaseCosts,
} from "./types";

interface ArticleMeta {
  title: string;
  revid: number;
  redirects?: string[];
}

interface ScreenJob {
  candidate: VerifyResult;
  target: Target;
  article: string;
  guesser: string;
  trial: number;
  id: string;
  transcriptPath: string;
}

export function buildCandidatesReport(opts: {
  run: string;
  search: SearchState;
  verify?: VerifyState;
  screenGuessers: string[];
  screenResultsBySlug: Map<string, ScreenGameSummary[]>;
  screenCost: number;
  answererModel: string;
}): CandidatesReport {
  const survivorsLeft = (opts.search.survivors ?? opts.search.pool).length;
  const verifyCost = opts.verify?.cost ?? 0;
  const phaseCosts = sumPhaseCosts({
    pool: opts.search.cost.pool,
    search: opts.search.cost.search,
    verify: verifyCost,
    screen: opts.screenCost,
  });

  const candidates: CandidateSummary[] = (opts.verify?.results ?? []).map((v) => {
    const games = opts.screenResultsBySlug.get(v.slug) ?? [];
    const wins = games.filter((g) => g.outcome === "won").length;
    const losses = games.filter((g) => g.outcome === "lost").length;
    const forfeits = games.filter((g) => g.outcome === "forfeit").length;
    const errors = games.filter((g) => g.outcome === "error").length;
    const candidateScreenCost = games.reduce((sum, g) => sum + g.cost, 0);
    return {
      title: v.title,
      asked: v.asked,
      category: opts.search.category,
      ...(v.revid !== undefined ? { revid: v.revid } : {}),
      foundAgainst: opts.search.guesser,
      survivorsLeft,
      verify: {
        pass: v.pass,
        ...(v.failedAt !== undefined ? { failedAt: v.failedAt } : {}),
        ...(v.said !== undefined ? { said: v.said } : {}),
        ...(v.wanted !== undefined ? { wanted: v.wanted } : {}),
        ...(v.reason !== undefined ? { reason: v.reason } : {}),
        ...(v.error !== undefined ? { error: v.error } : {}),
        answersCount: v.answers.length,
      },
      screen: {
        wins,
        games: games.length,
        losses,
        forfeits,
        errors,
        results: games,
      },
      cost: sumPhaseCosts({
        pool: opts.search.cost.pool,
        search: opts.search.cost.search,
        verify: verifyCost,
        screen: candidateScreenCost,
      }),
    };
  });

  // Sort passing candidates first; among passing, fewest screen wins (hardest) first.
  candidates.sort((a, b) => {
    if (a.verify.pass !== b.verify.pass) return a.verify.pass ? -1 : 1;
    if (a.screen.games !== b.screen.games && (a.screen.games === 0 || b.screen.games === 0)) {
      return b.screen.games - a.screen.games;
    }
    return a.screen.wins - b.screen.wins;
  });

  return {
    run: opts.run,
    category: opts.search.category,
    searchGuesser: opts.search.guesser,
    sorter: opts.search.sorter,
    answerer: opts.answererModel,
    screenGuessers: opts.screenGuessers,
    survivorsLeft,
    cost: phaseCosts,
    candidates,
  };
}

export interface RunScreenOptions {
  run: string;
  search: SearchState;
  verify: VerifyState;
  screenGuessers?: string[];
  screenTrials?: number;
  answererModel?: string;
  concurrency?: number;
  chat: ChatClient;
  jev: JevClient;
  budget: BudgetTracker;
  rootDir?: string;
  fetchArticleFn?: (title: string) => Promise<Article>;
  fetchRedirectsFn?: (title: string) => Promise<string[]>;
  log?: (msg: string) => void;
}

export interface RunScreenResult {
  report: CandidatesReport;
  stoppedForBudget: boolean;
  candidatesPath: string;
}

async function loadCandidateTarget(
  p: ReturnType<typeof adversarialPaths>,
  run: string,
  candidate: VerifyResult,
  category: SearchState["category"],
  fetchArticleFn: (title: string) => Promise<Article>,
  fetchRedirectsFn: (title: string) => Promise<string[]>,
): Promise<{ target: Target; article: string }> {
  const mdPath = p.articleMd(run, candidate.slug);
  const metaPath = p.articleMeta(run, candidate.slug);

  let article: string;
  let meta: ArticleMeta;

  if (existsSync(mdPath) && existsSync(metaPath)) {
    article = readFileSync(mdPath, "utf8");
    meta = JSON.parse(readFileSync(metaPath, "utf8")) as ArticleMeta;
  } else {
    const fetched = await fetchArticleFn(candidate.title);
    article = fetched.markdown;
    meta = { title: fetched.title, revid: fetched.revid };
    mkdirSync(dirname(mdPath), { recursive: true });
    writeFileSync(mdPath, article);
  }

  if (!meta.redirects) {
    meta.redirects = await fetchRedirectsFn(meta.title).catch(() => []);
    writeJson(metaPath, meta);
  }

  return {
    article,
    target: {
      id: candidate.slug,
      title: meta.title,
      category,
      revid: meta.revid,
      redirects: meta.redirects,
    },
  };
}

function toSummary(id: string, guesser: string, trial: number, result: GameResult): ScreenGameSummary {
  return {
    id,
    guesser,
    trial,
    outcome: result.outcome,
    turnsUsed: result.turnsUsed,
    cost: gameCost(result),
    transcript: `screen/${id}.json`,
  };
}

export async function runScreen(opts: RunScreenOptions): Promise<RunScreenResult> {
  const log = opts.log ?? console.log;
  const p = adversarialPaths(opts.rootDir ?? ADVERSARIAL_ROOT);
  const candidatesPath = p.candidates(opts.run);
  const answererModel = opts.answererModel ?? opts.verify.answerer ?? DEFAULT_ANSWERER;
  const screenGuessers = opts.screenGuessers?.length
    ? opts.screenGuessers
    : defaultScreenGuessers(opts.search.guesser);
  const trials = Math.max(1, opts.screenTrials ?? DEFAULT_SCREEN_TRIALS);
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_SCREEN_CONCURRENCY);
  const fetchArticleFn = opts.fetchArticleFn ?? ((t: string) => fetchArticle(t));
  const fetchRedirectsFn = opts.fetchRedirectsFn ?? ((t: string) => fetchRedirects(t));

  let baseScreenCost = 0;
  if (existsSync(candidatesPath)) {
    const prev = JSON.parse(readFileSync(candidatesPath, "utf8")) as Partial<CandidatesReport>;
    baseScreenCost = prev.cost?.screen ?? 0;
  }

  const passing = opts.verify.results.filter((r) => r.pass);
  const resultsBySlug = new Map<string, ScreenGameSummary[]>();
  const queue: ScreenJob[] = [];

  for (const candidate of passing) {
    const { target, article } = await loadCandidateTarget(
      p,
      opts.run,
      candidate,
      opts.search.category,
      fetchArticleFn,
      fetchRedirectsFn,
    );
    const completed: ScreenGameSummary[] = [];
    for (let trial = 1; trial <= trials; trial++) {
      for (const guesser of screenGuessers) {
        const id = gameId(guesser, candidate.slug, trial);
        const transcriptPath = p.screenTranscript(opts.run, id);
        if (existsSync(transcriptPath)) {
          const existing = JSON.parse(readFileSync(transcriptPath, "utf8")) as GameResult;
          if (existing.outcome !== "error") {
            completed.push(toSummary(id, guesser, trial, existing));
            continue;
          }
        }
        queue.push({ candidate, target, article, guesser, trial, id, transcriptPath });
      }
    }
    resultsBySlug.set(candidate.slug, completed);
  }

  const startSpend = opts.budget.spent.screen;
  const currentScreenCost = () => baseScreenCost + (opts.budget.spent.screen - startSpend);

  const saveReport = () => {
    const report = buildCandidatesReport({
      run: opts.run,
      search: opts.search,
      verify: opts.verify,
      screenGuessers,
      screenResultsBySlug: resultsBySlug,
      screenCost: currentScreenCost(),
      answererModel,
    });
    writeJson(candidatesPath, report);
    return report;
  };

  if (queue.length === 0) {
    const report = saveReport();
    log(`screen complete (${passing.length} candidates, 0 pending games)`);
    return { report, stoppedForBudget: false, candidatesPath };
  }

  log(`screening ${passing.length} verified candidate(s) across ${screenGuessers.join(", ")} (${queue.length} games pending)`);

  const screenChat = opts.budget.chatFor("screen", opts.chat);
  const screenJev = opts.budget.jevFor("screen", opts.jev);
  const answererSpec = parseGuesserSpec(answererModel);
  let stoppedForBudget = false;

  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    for (;;) {
      if (opts.budget.exhausted()) {
        if (queue.length > 0) stoppedForBudget = true;
        return;
      }
      const job = queue.shift();
      if (!job) return;
      const guesserSpec = parseGuesserSpec(job.guesser);
      const guesser = new LlmGuesser(screenChat, guesserSpec.model, undefined, guesserSpec.effort);
      const answerer = new LlmAnswerer(
        screenChat,
        answererSpec.model,
        job.target,
        job.article,
        true,
        undefined,
        answererSpec.effort !== undefined ? { effort: answererSpec.effort } : undefined,
      );
      const judge = new JevJudge(screenJev, job.target, firstParagraph(job.article));
      try {
        const result = await play({
          id: job.id,
          target: job.target,
          guesser,
          answerer,
          judge,
          guesserModel: job.guesser,
          answererModel,
          revealCategory: true,
          usage: () => ({ guesser: guesser.usage, answerer: answerer.usage, judge: judge.usage }),
          pauseOn: (e) => e instanceof BudgetExceededError,
        });
        writeJson(job.transcriptPath, result);
        const list = resultsBySlug.get(job.candidate.slug) ?? [];
        list.push(toSummary(job.id, job.guesser, job.trial, result));
        resultsBySlug.set(job.candidate.slug, list);
        saveReport();
        const outcome = result.outcome === "forfeit" ? `forfeit (${result.forfeitBy})` : result.outcome;
        log(
          `screen ${job.candidate.title} | ${job.guesser}: ${outcome} in ${result.turnsUsed} turns ($${gameCost(result).toFixed(3)})`,
        );
      } catch (err) {
        if (err instanceof BudgetExceededError) {
          stoppedForBudget = true;
          saveReport();
          return;
        }
        throw err;
      }
    }
  });

  await Promise.all(workers);
  const report = saveReport();

  for (const c of report.candidates.filter((x) => x.verify.pass)) {
    const details = c.screen.results.map((r) => `${r.guesser}: ${r.outcome} ${r.turnsUsed}t`).join(", ");
    log(`candidate ${c.title}: ${c.screen.wins}/${c.screen.games} wins${details ? ` (${details})` : ""}`);
  }
  if (stoppedForBudget) {
    log(`screen paused on budget ($${opts.budget.totalSpent().toFixed(2)} / $${opts.budget.budget.toFixed(2)})`);
  }

  return { report, stoppedForBudget, candidatesPath };
}
