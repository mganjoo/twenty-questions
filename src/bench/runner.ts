import { existsSync, readFileSync } from "node:fs";
import { LlmAnswerer } from "../engine/answerer";
import type { ChatClient } from "../engine/chat";
import { play } from "../engine/game";
import { LlmGuesser } from "../engine/guesser";
import type { JevClient } from "../engine/jev";
import { JevJudge } from "../engine/judge";
import { gameCost } from "../engine/scoring";
import { firstParagraph } from "../engine/wiki";
import type { GameResult } from "../engine/types";
import { ANSWERER } from "./config";
import { type StoredTarget, gameId, loadArticle, resultPath, writeJson } from "./store";

export interface Job {
  target: StoredTarget;
  guesser: string;
  trial: number;
}

export interface RunOptions {
  run: string;
  jobs: Job[];
  budget: number;
  concurrency: number;
  chat: ChatClient;
  jev: JevClient;
  log?: (msg: string) => void;
}

export function pendingJobs(run: string, jobs: Job[]): Job[] {
  return jobs.filter((j) => {
    const file = resultPath(j.target, run, gameId(j.guesser, j.target.id, j.trial));
    return !existsSync(file) || (JSON.parse(readFileSync(file, "utf8")) as GameResult).outcome === "error";
  });
}

export async function runJobs(o: RunOptions): Promise<{ spent: number; results: GameResult[]; stoppedForBudget: boolean }> {
  const log = o.log ?? console.log;
  const queue = pendingJobs(o.run, o.jobs);
  const results: GameResult[] = [];
  let spent = 0;
  let stoppedForBudget = false;
  const abort = new AbortController();

  async function one(job: Job) {
    const id = gameId(job.guesser, job.target.id, job.trial);
    const article = loadArticle(job.target);
    const guesser = new LlmGuesser(o.chat, job.guesser, abort.signal);
    const answerer = new LlmAnswerer(o.chat, ANSWERER, job.target, article, true, abort.signal);
    const judge = new JevJudge(o.jev, job.target, firstParagraph(article));
    const result = await play({
      id,
      target: job.target,
      guesser,
      answerer,
      judge,
      guesserModel: job.guesser,
      answererModel: ANSWERER,
      revealCategory: true,
      usage: () => ({ guesser: guesser.usage, answerer: answerer.usage, judge: judge.usage }),
    });
    spent += gameCost(result);
    if (spent > o.budget * 1.15) abort.abort();
    writeJson(resultPath(job.target, o.run, id), result);
    results.push(result);
    const outcome = result.outcome === "forfeit" ? `forfeit (${result.forfeitBy})` : result.outcome;
    log(`${outcome.padEnd(18)} ${String(result.turnsUsed).padStart(2)} turns  $${gameCost(result).toFixed(3)}  ${id}   [spent $${spent.toFixed(2)}]`);
  }

  const workers = Array.from({ length: o.concurrency }, async () => {
    for (;;) {
      if (spent >= o.budget) {
        stoppedForBudget = queue.length > 0;
        return;
      }
      const job = queue.shift();
      if (!job) return;
      try {
        await one(job);
      } catch (e) {
        log(`crashed ${job.guesser} ${job.target.id}: ${(e as Error).message}`);
      }
    }
  });
  await Promise.all(workers);
  return { spent, results, stoppedForBudget };
}
