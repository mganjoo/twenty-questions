import { existsSync, readFileSync } from "node:fs";
import { LlmAnswerer } from "../engine/answerer";
import type { ChatClient, ReasoningEffort } from "../engine/chat";
import { play } from "../engine/game";
import { LlmGuesser } from "../engine/guesser";
import type { JevClient } from "../engine/jev";
import { JevJudge } from "../engine/judge";
import { formatGuesserKey, gameCost, parseGuesserSpec } from "../engine/scoring";
import { firstParagraph } from "../engine/wiki";
import type { GameResult } from "../engine/types";
import { ANSWERER } from "./config";
import { type StoredTarget, gameId, loadArticle, resultPath, writeJson } from "./store";

export interface Job {
  target: StoredTarget;
  guesser: string;
  effort?: ReasoningEffort;
  trial: number;
}

export interface RunOptions {
  run: string;
  jobs: Job[];
  budget: number;
  concurrency: number;
  chat: ChatClient;
  jev: JevClient;
  answerer?: string;
  log?: (msg: string) => void;
  loadArticle?: typeof loadArticle;
  resultPath?: typeof resultPath;
  writeJson?: typeof writeJson;
}

export function pendingJobs(run: string, jobs: Job[], pathOf: typeof resultPath = resultPath): Job[] {
  return jobs.filter((j) => {
    const file = pathOf(j.target, run, gameId(j.guesser, j.target.id, j.trial, j.effort));
    return !existsSync(file) || (JSON.parse(readFileSync(file, "utf8")) as GameResult).outcome === "error";
  });
}

export async function runJobs(o: RunOptions): Promise<{ spent: number; results: GameResult[]; stoppedForBudget: boolean }> {
  const log = o.log ?? console.log;
  const load = o.loadArticle ?? loadArticle;
  const pathOf = o.resultPath ?? resultPath;
  const save = o.writeJson ?? writeJson;
  const queue = pendingJobs(o.run, o.jobs, pathOf);
  const results: GameResult[] = [];
  let spent = 0;
  let stoppedForBudget = false;
  const abort = new AbortController();
  const answererSpec = parseGuesserSpec(o.answerer ?? ANSWERER);
  const answererModel = answererSpec.model;
  const answererEffort = answererSpec.effort;
  const answererLabel = formatGuesserKey(answererModel, answererEffort);

  async function one(job: Job) {
    const id = gameId(job.guesser, job.target.id, job.trial, job.effort);
    const article = load(job.target);
    const guesser = new LlmGuesser(o.chat, job.guesser, abort.signal, job.effort);
    const answerer = new LlmAnswerer(
      o.chat,
      answererModel,
      job.target,
      article,
      true,
      abort.signal,
      answererEffort !== undefined ? { effort: answererEffort } : undefined,
    );
    const judge = new JevJudge(o.jev, job.target, firstParagraph(article));
    const result = await play({
      id,
      target: job.target,
      guesser,
      answerer,
      judge,
      guesserModel: job.guesser,
      guesserEffort: job.effort,
      answererModel: answererLabel,
      revealCategory: true,
      usage: () => ({ guesser: guesser.usage, answerer: answerer.usage, judge: judge.usage }),
    });
    spent += gameCost(result);
    if (spent > o.budget * 1.15) abort.abort();
    save(pathOf(job.target, o.run, id), result);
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
        log(`crashed ${formatGuesserKey(job.guesser, job.effort)} ${job.target.id}: ${(e as Error).message}`);
      }
    }
  });
  await Promise.all(workers);
  return { spent, results, stoppedForBudget };
}
