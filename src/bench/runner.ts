import { existsSync, readFileSync } from "node:fs";
import { LlmAnswerer } from "../engine/answerer";
import { type ChatClient, KeyError, type ReasoningEffort } from "../engine/chat";
import { play } from "../engine/game";
import { type EffortSchedule, LlmGuesser, formatEffortSchedule, handoffBrief, normalizeEffortSchedule } from "../engine/guesser";
import type { JevClient } from "../engine/jev";
import { JevJudge } from "../engine/judge";
import { MAX_TURNS } from "../engine/rules";
import { formatGuesserKey, gameCost, parseGuesserSpec } from "../engine/scoring";
import { firstParagraph } from "../engine/wiki";
import type { GameEvent, GameResult } from "../engine/types";
import { ANSWERER } from "./config";
import { type StoredTarget, gameId, loadArticle, resultPath, writeJson } from "./store";

export interface Job {
  target: StoredTarget;
  guesser: string;
  effort?: ReasoningEffort;
  effortSchedule?: EffortSchedule | string;
  trial: number;
}

export function jobGameId(j: Job): string {
  return gameId(j.guesser, j.target.id, j.trial, j.effort, j.effortSchedule);
}

export function jobGuesserKey(j: Job): string {
  return formatGuesserKey(
    j.guesser,
    j.effort,
    j.effortSchedule !== undefined ? formatEffortSchedule(j.effortSchedule) : undefined,
  );
}

export interface RunMeta {
  run: string;
  maxTurns: number;
  revealCategory: boolean;
  freshTurns?: boolean;
  answerer: string;
}

export interface RunOptions {
  run: string;
  jobs: Job[];
  budget: number;
  concurrency: number;
  chat: ChatClient;
  jev: JevClient;
  answerer?: string;
  revealCategory?: boolean;
  maxTurns?: number;
  freshTurns?: boolean;
  runMetaPath?: string;
  log?: (msg: string) => void;
  loadArticle?: typeof loadArticle;
  resultPath?: typeof resultPath;
  writeJson?: typeof writeJson;
}

export function pendingJobs(run: string, jobs: Job[], pathOf: typeof resultPath = resultPath): Job[] {
  return jobs.filter((j) => {
    const file = pathOf(j.target, run, jobGameId(j));
    return !existsSync(file) || (JSON.parse(readFileSync(file, "utf8")) as GameResult).outcome === "error";
  });
}

function assertRunConsistency(
  o: RunOptions,
  pathOf: typeof resultPath,
  maxTurns: number,
  revealCategory: boolean,
): void {
  function checkHistory(freshTurns = false) {
    if (freshTurns !== Boolean(o.freshTurns)) {
      throw new Error(`run "${o.run}" already uses freshTurns=${freshTurns}; pick a separate --run name`);
    }
  }
  if (o.runMetaPath && existsSync(o.runMetaPath)) {
    const meta = JSON.parse(readFileSync(o.runMetaPath, "utf8")) as Partial<RunMeta>;
    checkHistory(meta.freshTurns);
    if (meta.maxTurns !== undefined && meta.maxTurns !== maxTurns) {
      throw new Error(`run "${o.run}" already uses maxTurns=${meta.maxTurns} (requested ${maxTurns}); pick a separate --run name`);
    }
    if (meta.revealCategory !== undefined && meta.revealCategory !== revealCategory) {
      throw new Error(`run "${o.run}" already uses revealCategory=${meta.revealCategory} (requested ${revealCategory}); pick a separate --run name`);
    }
  }
  for (const j of o.jobs) {
    const file = pathOf(j.target, o.run, jobGameId(j));
    if (!existsSync(file)) continue;
    const prev = JSON.parse(readFileSync(file, "utf8")) as GameResult;
    if (prev.outcome === "error") continue;
    checkHistory(prev.freshTurns);
    const prevTurns = prev.maxTurns ?? MAX_TURNS;
    if (prevTurns !== maxTurns) {
      throw new Error(`run "${o.run}" already has games with maxTurns=${prevTurns} (requested ${maxTurns}); pick a separate --run name`);
    }
    if (prev.target.category && prev.revealCategory !== revealCategory) {
      throw new Error(`run "${o.run}" already has games with revealCategory=${prev.revealCategory} (requested ${revealCategory}); pick a separate --run name`);
    }
  }
}

export async function runJobs(o: RunOptions): Promise<{
  spent: number;
  results: GameResult[];
  stoppedForBudget: boolean;
  keyError?: KeyError;
}> {
  const maxTurns = o.maxTurns ?? MAX_TURNS;
  if (!Number.isInteger(maxTurns) || maxTurns < 1) {
    throw new Error(`--max-turns needs a positive integer, got ${maxTurns}`);
  }
  const revealCategory = o.revealCategory ?? true;
  const log = o.log ?? console.log;
  const load = o.loadArticle ?? loadArticle;
  const pathOf = o.resultPath ?? resultPath;
  const save = o.writeJson ?? writeJson;
  assertRunConsistency(o, pathOf, maxTurns, revealCategory);
  const queue = pendingJobs(o.run, o.jobs, pathOf);
  const results: GameResult[] = [];
  let spent = 0;
  let stoppedForBudget = false;
  let keyError: KeyError | undefined;
  const abort = new AbortController();
  const history = o.freshTurns ? { freshTurns: true } : {};
  const answererSpec = parseGuesserSpec(o.answerer ?? ANSWERER);
  const answererModel = answererSpec.model;
  const answererEffort = answererSpec.effort;
  const answererLabel = formatGuesserKey(answererModel, answererEffort);

  if (o.runMetaPath && !existsSync(o.runMetaPath) && queue.length > 0) {
    save(o.runMetaPath, { run: o.run, maxTurns, revealCategory, answerer: answererLabel, ...history } satisfies RunMeta);
  }

  async function one(job: Job) {
    const schedule = job.effortSchedule !== undefined ? normalizeEffortSchedule(job.effortSchedule) : undefined;
    const scheduleSpec = schedule ? formatEffortSchedule(schedule) : undefined;
    const id = jobGameId(job);
    const article = load(job.target);
    let activeModel = job.guesser;
    const chat: ChatClient = {
      chat: (req, signal, onRetry) => {
        if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        activeModel = req.model;
        return o.chat.chat(req, signal, onRetry);
      },
    };
    const makeGuesser = () => new LlmGuesser(chat, job.guesser, abort.signal, job.effort, maxTurns, schedule);
    let guesser = makeGuesser();
    const events: GameEvent[] = [];
    const answerer = new LlmAnswerer(
      chat,
      answererModel,
      job.target,
      article,
      true,
      abort.signal,
      answererEffort !== undefined ? { effort: answererEffort } : undefined,
    );
    const judge = new JevJudge(o.jev, job.target, firstParagraph(article));
    let result: GameResult;
    try {
      result = await play({
        id,
        target: job.target,
        // A fresh request per move keeps the public game state, but no tool
        // history or provider thinking. Retries within a move stay intact.
        guesser: o.freshTurns ? {
          next(input, onNudge) {
            if (events.length) {
              guesser = makeGuesser().carryOver(guesser);
              input = handoffBrief(revealCategory ? job.target.category : null, events, maxTurns);
            }
            return guesser.next(input, onNudge);
          },
        } : guesser,
        onEvent: o.freshTurns ? (event) => events.push(event) : undefined,
        answerer,
        judge,
        guesserModel: job.guesser,
        guesserEffort: job.effort,
        answererModel: answererLabel,
        revealCategory,
        maxTurns,
        usage: () => ({ guesser: guesser.usage, answerer: answerer.usage, judge: judge.usage }),
        pauseOn: (e) => e instanceof KeyError || (keyError !== undefined && abort.signal.aborted),
      });
    } catch (e) {
      spent += guesser.usage.cost + answerer.usage.cost + judge.usage.cost;
      if (e instanceof KeyError) {
        if (!keyError) {
          keyError = e;
          const model = e.model ?? activeModel;
          const provider = e.provider ? ` [${e.provider}]` : "";
          log(`stopping run: ${e.problem} on ${model}${provider} — ${e.message}`);
          abort.abort(e);
        }
        return;
      }
      if (keyError && abort.signal.aborted) return;
      throw e;
    }
    spent += gameCost(result);
    if (spent > o.budget * 1.15) abort.abort();
    // Never write a forfeit/error caused while winding down after a KeyError abort.
    if (keyError && (result.outcome === "error" || result.outcome === "forfeit")) return;
    result = {
      ...result,
      ...history,
      ...(scheduleSpec !== undefined ? { guesserEffortSchedule: scheduleSpec } : {}),
      guesserCalls: guesser.calls,
    };
    save(pathOf(job.target, o.run, id), result);
    results.push(result);
    const outcome = result.outcome === "forfeit" ? `forfeit (${result.forfeitBy})` : result.outcome;
    log(`${outcome.padEnd(18)} ${String(result.turnsUsed).padStart(2)} turns  $${gameCost(result).toFixed(3)}  ${id}   [spent $${spent.toFixed(2)}]`);
  }

  const workers = Array.from({ length: o.concurrency }, async () => {
    for (;;) {
      if (keyError) return;
      if (spent >= o.budget) {
        stoppedForBudget = queue.length > 0;
        return;
      }
      const job = queue.shift();
      if (!job) return;
      try {
        await one(job);
      } catch (e) {
        log(`crashed ${jobGuesserKey(job)} ${job.target.id}: ${(e as Error).message}`);
      }
    }
  });
  await Promise.all(workers);
  return { spent, results, stoppedForBudget, ...(keyError ? { keyError } : {}) };
}
