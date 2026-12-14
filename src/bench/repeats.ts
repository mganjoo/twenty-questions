import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { MAX_TURNS } from "../engine/rules";
import { formatGuesserKey, gameCost, parseGuesserSpec } from "../engine/scoring";
import type { GameResult } from "../engine/types";
import { ANSWERER, ROOT } from "./config";
import type { Job } from "./runner";
import { type BenchStore, type StoredTarget, resolveBenchStore } from "./store";

// Plans (and later scores) repeat trials on targets where the arms' original games
// disagreed. Read-only: playing the plan (--play) is left to cli.ts. It prints
// target ids, so its output belongs in a terminal and nowhere in git.

export const DEFAULT_ARMS = ["google/gemini-4-neon@high", "openai/gpt-6.2-sol@high", "openai/gpt-6.2-astra@medium"];

// Changes here since the original games may mean the repeats play under different prompts or rules.
export const PROMPT_FILES = ["rules.ts", "answerer.ts", "guesser.ts", "game.ts", "judge.ts"].map((f) => `src/engine/${f}`);

export interface Split {
  targetId: string;
  // Original outcome per arm; arms without a scored original are absent.
  won: Record<string, boolean>;
  // The first two arms (Neon vs Sol by default) disagreed.
  priority: boolean;
}

export interface PlannedJob {
  arm: string;
  targetId: string;
  trial: number;
}

export interface ArmBudget {
  arm: string;
  games: number;
  perGame: number | null;
  total: number | null;
}

export interface PairScore {
  a: string;
  b: string;
  targets: number;
  pairs: number;
  winRate: { a: number; b: number };
  diff: number;
  aOnly: number;
  bOnly: number;
  // Exact two-sided McNemar test on the discordant pairs.
  p: number;
}

const armOf = (g: GameResult) => formatGuesserKey(g.guesser, g.guesserEffort);
const trialOf = (g: GameResult) => Number(/__t(\d+)$/.exec(g.id)?.[1] ?? 1);
const byTrial = (x: GameResult, y: GameResult) => trialOf(x) - trialOf(y);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

// Each arm's first scored game per target: what disagreement is judged on.
export function originalGames(results: GameResult[], arms: string[]): Map<string, Map<string, GameResult>> {
  const out = new Map<string, Map<string, GameResult>>();
  for (const g of [...results].sort(byTrial)) {
    const arm = armOf(g);
    if (!arms.includes(arm) || g.outcome === "error") continue;
    const games = out.get(g.target.id) ?? new Map<string, GameResult>();
    if (!games.has(arm)) games.set(arm, g);
    out.set(g.target.id, games);
  }
  return out;
}

export function selectSplits(results: GameResult[], arms: string[]): Split[] {
  const out: Split[] = [];
  for (const [targetId, games] of originalGames(results, arms)) {
    const won = Object.fromEntries([...games].map(([arm, g]) => [arm, g.outcome === "won"]));
    if (new Set(Object.values(won)).size < 2) continue;
    const [x, y] = [won[arms[0]!], won[arms[1]!]];
    out.push({ targetId, won, priority: x !== undefined && y !== undefined && x !== y });
  }
  return out.sort((a, b) => Number(b.priority) - Number(a.priority) || a.targetId.localeCompare(b.targetId));
}

// Jobs come out round by round, so stopping early (budget) still leaves arms paired.
export function planJobs(splits: Split[], arms: string[], existing: GameResult[], repeats: number): PlannedJob[] {
  const last = new Map<string, number>();
  // Errored games count too: their files exist, so their trial numbers are taken.
  for (const g of existing) {
    const key = `${armOf(g)}|${g.target.id}`;
    last.set(key, Math.max(last.get(key) ?? 0, trialOf(g)));
  }
  const jobs: PlannedJob[] = [];
  for (const priority of [true, false])
    for (let round = 1; round <= repeats; round++)
      for (const s of splits.filter((s) => s.priority === priority))
        for (const arm of arms) jobs.push({ arm, targetId: s.targetId, trial: (last.get(`${arm}|${s.targetId}`) ?? 0) + round });
  return jobs;
}

// Per-game cost of each arm on the selected targets, falling back to all its past games.
export function estimateBudget(jobs: PlannedJob[], history: GameResult[], arms: string[]): ArmBudget[] {
  const targets = new Set(jobs.map((j) => j.targetId));
  return arms.map((arm) => {
    const past = history.filter((g) => armOf(g) === arm && g.outcome !== "error");
    const onTargets = past.filter((g) => targets.has(g.target.id));
    const sample = onTargets.length ? onTargets : past;
    const games = jobs.filter((j) => j.arm === arm).length;
    const perGame = sample.length ? mean(sample.map(gameCost)) : null;
    return { arm, games, perGame, total: perGame === null ? null : perGame * games };
  });
}

export function toJobs(planned: PlannedJob[], targets: StoredTarget[]): Job[] {
  const byId = new Map(targets.map((t) => [t.id, t]));
  return planned.flatMap(({ arm, targetId, trial }) => {
    const target = byId.get(targetId);
    if (!target) return [];
    const { model, effort } = parseGuesserSpec(arm);
    return [{ target, guesser: model, ...(effort !== undefined ? { effort } : {}), trial }];
  });
}

export function driftWarnings(
  originals: GameResult[],
  targets: StoredTarget[],
  commitsSince: (iso: string) => string[],
): string[] {
  const warnings: string[] = [];
  const differs = (label: string, seen: unknown[], current: unknown) => {
    const other = [...new Set(seen)].filter((v) => v !== current);
    if (other.length) warnings.push(`${label} differs: original games used ${other.join(", ")}, current is ${current}`);
  };
  differs("answerer", originals.map((g) => g.answerer), ANSWERER);
  differs("maxTurns", originals.map((g) => g.maxTurns ?? MAX_TURNS), MAX_TURNS);
  differs("revealCategory", originals.map((g) => g.revealCategory), true);

  const revids = new Map(targets.map((t) => [t.id, t.revid]));
  const ids = [...new Set(originals.map((g) => g.target.id))];
  const missing = ids.filter((id) => !revids.has(id));
  if (missing.length) warnings.push(`not in the current target list: ${missing.join(", ")}`);
  const moved = ids.filter((id) => revids.has(id) && originals.some((g) => g.target.id === id && g.target.revid !== revids.get(id)));
  if (moved.length) warnings.push(`article revision differs from the original games: ${moved.join(", ")}`);

  const since = originals.map((g) => g.startedAt).filter(Boolean).sort()[0];
  if (since) {
    try {
      const commits = commitsSince(since);
      if (commits.length) warnings.push(`prompt/rules code changed since the original games, check before running: ${commits.join("; ")}`);
    } catch {
      warnings.push("could not read git history to check for prompt changes");
    }
  }
  return warnings;
}

function mcnemar(aOnly: number, bOnly: number): number {
  const n = aOnly + bOnly;
  let term = 0.5 ** n;
  let tail = 0;
  for (let k = 0; k <= Math.min(aOnly, bOnly); k++) {
    tail += term;
    term *= (n - k) / (k + 1);
  }
  return Math.min(1, 2 * tail);
}

// Pairs the two arms' k-th repeat on each target. Pass only repeat games: the
// originals picked the targets, so counting them would inflate the difference.
export function scorePairs(repeats: GameResult[], arms: string[]): PairScore[] {
  const games = new Map<string, boolean[]>();
  for (const g of [...repeats].sort(byTrial)) {
    if (g.outcome === "error") continue;
    const key = `${armOf(g)}|${g.target.id}`;
    games.set(key, [...(games.get(key) ?? []), g.outcome === "won"]);
  }
  const targets = [...new Set(repeats.map((g) => g.target.id))];
  const out: PairScore[] = [];
  arms.forEach((a, i) => {
    for (const b of arms.slice(i + 1)) {
      const pairs: Array<[boolean, boolean]> = [];
      let shared = 0;
      for (const t of targets) {
        const x = games.get(`${a}|${t}`) ?? [];
        const y = games.get(`${b}|${t}`) ?? [];
        const n = Math.min(x.length, y.length);
        if (n) shared++;
        for (let k = 0; k < n; k++) pairs.push([x[k]!, y[k]!]);
      }
      if (!pairs.length) continue;
      const aOnly = pairs.filter(([x, y]) => x && !y).length;
      const bOnly = pairs.filter(([x, y]) => !x && y).length;
      const winRate = { a: mean(pairs.map(([x]) => Number(x))), b: mean(pairs.map(([, y]) => Number(y))) };
      out.push({ a, b, targets: shared, pairs: pairs.length, winRate, diff: winRate.a - winRate.b, aOnly, bOnly, p: mcnemar(aOnly, bOnly) });
    }
  });
  return out;
}

const usd = (x: number | null) => (x === null ? "no history" : `$${x.toFixed(2)}`);
const pct = (x: number) => `${(x * 100).toFixed(0)}%`;

export function formatPlan(splits: Split[], jobs: PlannedJob[], budget: ArmBudget[], arms: string[]): string[] {
  const priority = splits.filter((s) => s.priority).length;
  const lines = [`${splits.length} disagreement targets (${priority} split ${arms[0]} vs ${arms[1]}), ${jobs.length} games`, ""];
  for (const s of splits) {
    const outcomes = arms.map((a) => `${a} ${s.won[a] === undefined ? "-" : s.won[a] ? "won" : "lost"}`).join(", ");
    lines.push(`${s.priority ? "*" : " "} ${s.targetId}  (${outcomes})`);
    for (const arm of arms) {
      const trials = jobs.filter((j) => j.arm === arm && j.targetId === s.targetId).map((j) => `t${j.trial}`);
      lines.push(`    ${arm.padEnd(34)} ${trials.join(" ")}`);
    }
  }
  lines.push("", "budget estimate from past games:");
  for (const b of budget) {
    lines.push(`  ${b.arm.padEnd(34)} ${String(b.games).padStart(3)} games × ${b.perGame === null ? "?" : `$${b.perGame.toFixed(3)}`} = ${usd(b.total)}`);
  }
  const known = budget.flatMap((b) => (b.total === null ? [] : [b.total]));
  const unknown = budget.length - known.length;
  lines.push(`  total ${usd(known.reduce((a, b) => a + b, 0))}${unknown ? ` (excludes ${unknown} arm(s) with no history)` : ""}`);
  return lines;
}

export function formatScores(scores: PairScore[]): string[] {
  if (!scores.length) return ["no paired repeat games yet"];
  return [
    "paired repeats on disagreement targets (not a season win rate)",
    ...scores.map(
      (s) =>
        `${s.a} vs ${s.b}: ${pct(s.winRate.a)} vs ${pct(s.winRate.b)}, diff ${s.diff >= 0 ? "+" : ""}${pct(s.diff)}, ` +
        `${s.pairs} pairs on ${s.targets} targets, only-one-won ${s.aOnly}/${s.bOnly}, McNemar p=${s.p.toFixed(3)}`,
    ),
  ];
}

export function parseRepeatsArgs(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      run: { type: "string", default: "full-1" },
      into: { type: "string" },
      arms: { type: "string" },
      repeats: { type: "string", default: "3" },
      score: { type: "boolean", default: false },
      // Planning is the default; accepted so the intent can be spelled out.
      "dry-run": { type: "boolean", default: false },
      play: { type: "boolean", default: false },
      budget: { type: "string" },
      concurrency: { type: "string", default: "4" },
      route: { type: "string" },
      suite: { type: "string" },
      "targets-file": { type: "string" },
    },
  });
  const arms = (values.arms ? values.arms.split(",") : DEFAULT_ARMS).map((spec) => {
    const { model, effort } = parseGuesserSpec(spec.trim());
    return formatGuesserKey(model, effort);
  });
  if (new Set(arms).size < 2) throw new Error("--arms needs at least two different model@effort configs");
  const repeats = Number(values.repeats);
  if (!Number.isInteger(repeats) || repeats < 1) throw new Error(`--repeats needs a positive integer, got ${values.repeats}`);
  const run = values.run!;
  const into = values.into ?? `${run}-repeats`;
  if (into === run) throw new Error("--into must differ from --run, or the repeats would count on the leaderboard");
  const play = values.play!;
  if (play && values.score) throw new Error("--play and --score are separate steps");
  if (play && values["dry-run"]) throw new Error("--play and --dry-run contradict each other");
  if (play && values.budget === undefined) throw new Error("--play needs --budget");
  // A NaN budget would never be reached.
  const budget = values.budget === undefined ? undefined : Number(values.budget);
  if (budget !== undefined && !(budget > 0)) throw new Error(`--budget needs a positive number, got ${values.budget}`);
  const concurrency = Number(values.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error(`--concurrency needs a positive integer, got ${values.concurrency}`);
  return {
    run,
    into,
    arms: [...new Set(arms)],
    repeats,
    score: values.score!,
    play,
    budget,
    concurrency,
    route: values.route,
    suite: values.suite,
    targetsFile: values["targets-file"],
  };
}

function gitCommitsSince(iso: string): string[] {
  const out = execFileSync("git", ["log", `--since=${iso}`, "--format=%h %s", "--", ...PROMPT_FILES], { cwd: ROOT, encoding: "utf8" });
  return out.split("\n").filter(Boolean);
}

export function runRepeats(
  args: ReturnType<typeof parseRepeatsArgs>,
  deps: { store?: BenchStore; commitsSince?: (iso: string) => string[]; log?: (msg: string) => void } = {},
): PlannedJob[] {
  const log = deps.log ?? console.log;
  const store = deps.store ?? resolveBenchStore({ suite: args.suite, targetsFile: args.targetsFile });
  const repeated = store.loadResults(args.into);
  if (args.score) {
    for (const line of formatScores(scorePairs(repeated, args.arms))) log(line);
    return [];
  }
  const source = store.loadResults(args.run);
  if (!source.length) throw new Error(`no results in run "${args.run}"`);
  const splits = selectSplits(source, args.arms);
  // Numbered from the source run alone, so a rerun plans the same trials and only
  // the ones without a result in --into are left. Errored games are replayed.
  const done = new Set(repeated.filter((g) => g.outcome !== "error").map((g) => `${armOf(g)}|${g.target.id}|${trialOf(g)}`));
  const planned = planJobs(splits, args.arms, source, args.repeats);
  const jobs = planned.filter((j) => !done.has(`${j.arm}|${j.targetId}|${j.trial}`));
  const ids = new Set(splits.map((s) => s.targetId));
  const originals = [...originalGames(source, args.arms)].filter(([id]) => ids.has(id)).flatMap(([, games]) => [...games.values()]);
  log(`${args.play ? "playing" : "dry run"}: from ${args.run}, new games go in ${args.into}; answerer ${ANSWERER}`);
  if (planned.length > jobs.length) log(`${planned.length - jobs.length} planned games already in ${args.into}`);
  for (const line of formatPlan(splits, jobs, estimateBudget(jobs, source, args.arms), args.arms)) log(line);
  for (const w of driftWarnings(originals, store.loadTargets(), deps.commitsSince ?? gitCommitsSince)) log(`warning: ${w}`);
  return jobs;
}
