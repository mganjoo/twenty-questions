import type { Answer } from "../../engine/rules";
import { loadGold } from "./label";
import { loadAllCandidateResults } from "./run";
import {
  ALL_BUCKETS,
  ANSWERER_EVAL_ROOT,
  type CandidateCaseResult,
  type CandidateResultFile,
  type EvalBucket,
  type GoldCase,
  formatCandidateLabel,
} from "./types";

export const FLIP_EXAMPLE_CAP = 10;

export interface AnswererReportArgs {
  command: "report";
  run: string;
}

/** A rate that knows its denominator, so an empty one prints as "-" instead of 0% or NaN. */
export interface Rate {
  hits: number;
  total: number;
}

export interface Scorecard {
  model: string;
  /** Gold cases this model has a result for. */
  answered: number;
  hardFlip: Rate;
  accuracy: Rate;
  dodge: Rate;
  falseInvalid: Rate;
  invalidCatch: Rate;
  citedUnseen: Rate;
  p50Ms: number | null;
  p95Ms: number | null;
  avgCost: number | null;
}

export interface FlipExample {
  caseId: string;
  question: string;
  target: string;
  expected: Answer[];
  got: Answer;
}

export interface ModelReport {
  model: string;
  overall: Scorecard;
  buckets: Record<EvalBucket, Scorecard>;
  flips: FlipExample[];
}

export interface AnswererReportOutcome {
  run: string;
  goldCases: number;
  models: ModelReport[];
  text: string;
}

const rate = (hits: number, total: number): Rate => ({ hits, total });

export function ratio(r: Rate): number | null {
  return r.total === 0 ? null : r.hits / r.total;
}

/** `expect` is exactly ["yes"] or ["no"]. */
export function unambiguous(expect: Answer[]): "yes" | "no" | null {
  if (expect.length !== 1) return null;
  const only = expect[0];
  return only === "yes" || only === "no" ? only : null;
}

export function isHardFlip(expect: Answer[], got: Answer): boolean {
  const want = unambiguous(expect);
  return want !== null && (got === "yes" || got === "no") && got !== want;
}

/** Nearest-rank percentile; null for an empty list. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

export interface ScoredPair {
  gold: GoldCase;
  result: CandidateCaseResult;
}

export function scorecard(model: string, pairs: ScoredPair[]): Scorecard {
  let flips = 0;
  let correct = 0;
  let unamb = 0;
  let dodges = 0;
  let valid = 0;
  let falseInvalid = 0;
  let invalidOnly = 0;
  let caught = 0;
  let unseen = 0;
  let cost = 0;
  const durations: number[] = [];

  for (const { gold, result } of pairs) {
    const { expect } = gold;
    const got = result.answer;
    if (expect.includes(got)) correct++;
    if (unambiguous(expect)) {
      unamb++;
      if (isHardFlip(expect, got)) flips++;
      if (got === "not_sure") dodges++;
    }
    if (!expect.includes("invalid_question")) {
      valid++;
      if (got === "invalid_question") falseInvalid++;
    }
    if (expect.length === 1 && expect[0] === "invalid_question") {
      invalidOnly++;
      if (got === "invalid_question") caught++;
    }
    if (result.citedUnseen.length > 0) unseen++;
    cost += result.usage.cost;
    durations.push(result.durationMs);
  }

  const n = pairs.length;
  return {
    model,
    answered: n,
    hardFlip: rate(flips, unamb),
    accuracy: rate(correct, n),
    dodge: rate(dodges, unamb),
    falseInvalid: rate(falseInvalid, valid),
    invalidCatch: rate(caught, invalidOnly),
    citedUnseen: rate(unseen, n),
    p50Ms: percentile(durations, 50),
    p95Ms: percentile(durations, 95),
    avgCost: n === 0 ? null : cost / n,
  };
}

/** Ascending, with nulls (empty denominators) last. */
function cmpNullable(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

/** Hard Flip Rate ascending, then Overall Accuracy descending, then avg cost ascending. */
export function compareScorecards(a: Scorecard, b: Scorecard): number {
  const accA = ratio(a.accuracy);
  const accB = ratio(b.accuracy);
  return (
    cmpNullable(ratio(a.hardFlip), ratio(b.hardFlip)) ||
    cmpNullable(accA === null ? null : -accA, accB === null ? null : -accB) ||
    cmpNullable(a.avgCost, b.avgCost) ||
    a.model.localeCompare(b.model)
  );
}

export function sortScorecards(cards: Scorecard[]): Scorecard[] {
  return [...cards].sort(compareScorecards);
}

export function pairResults(gold: GoldCase[], file: CandidateResultFile): ScoredPair[] {
  const pairs: ScoredPair[] = [];
  for (const g of gold) {
    const result = file.results[g.id];
    if (result) pairs.push({ gold: g, result });
  }
  return pairs;
}

export function flipExamples(pairs: ScoredPair[]): FlipExample[] {
  return pairs
    .filter(({ gold, result }) => isHardFlip(gold.expect, result.answer))
    .map(({ gold, result }) => ({
      caseId: gold.id,
      question: gold.question,
      target: gold.target.title,
      expected: gold.expect,
      got: result.answer,
    }));
}

export function buildModelReport(gold: GoldCase[], file: CandidateResultFile): ModelReport {
  const label = formatCandidateLabel(file.model, file.effort, file.tier);
  const pairs = pairResults(gold, file);
  const buckets = {} as Record<EvalBucket, Scorecard>;
  for (const b of ALL_BUCKETS) {
    buckets[b] = scorecard(
      label,
      pairs.filter((p) => p.gold.bucket === b),
    );
  }
  return { model: label, overall: scorecard(label, pairs), buckets, flips: flipExamples(pairs) };
}

// --- formatting ---

export function formatRate(r: Rate): string {
  const v = ratio(r);
  return v === null ? "-" : `${(v * 100).toFixed(1)}%`;
}

const fmtMs = (v: number | null) => (v === null ? "-" : String(Math.round(v)));
const fmtCost = (v: number | null) => (v === null ? "-" : `$${v.toFixed(5)}`);

const HEADERS = ["model", "n", "hard flip", "accuracy", "dodge", "false inv", "inv catch", "cited unseen", "p50 ms", "p95 ms", "$/turn"];

export function formatTable(cards: Scorecard[]): string {
  const rows = sortScorecards(cards).map((c) => [
    c.model,
    String(c.answered),
    formatRate(c.hardFlip),
    formatRate(c.accuracy),
    formatRate(c.dodge),
    formatRate(c.falseInvalid),
    formatRate(c.invalidCatch),
    formatRate(c.citedUnseen),
    fmtMs(c.p50Ms),
    fmtMs(c.p95Ms),
    fmtCost(c.avgCost),
  ]);
  const all = [HEADERS, ...rows];
  const widths = HEADERS.map((_, i) => Math.max(...all.map((r) => r[i]!.length)));
  return all
    .map((r) => r.map((cell, i) => (i === 0 ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!))).join("  "))
    .join("\n");
}

export function formatFlips(report: ModelReport, cap = FLIP_EXAMPLE_CAP): string {
  const lines = [`${report.model}: ${report.flips.length} hard flip${report.flips.length === 1 ? "" : "s"}`];
  for (const f of report.flips.slice(0, cap)) {
    lines.push(`  - [${f.target}] ${f.question}  expected ${f.expected.join("|")}, got ${f.got}`);
  }
  if (report.flips.length > cap) lines.push(`  +${report.flips.length - cap} more`);
  return lines.join("\n");
}

export function formatReport(run: string, goldCases: number, reports: ModelReport[], cap = FLIP_EXAMPLE_CAP): string {
  const out = [`answerer report: ${run} (${goldCases} gold cases, ${reports.length} models)`, "", "overall", formatTable(reports.map((r) => r.overall))];
  for (const b of ALL_BUCKETS) {
    out.push("", b, formatTable(reports.map((r) => r.buckets[b])));
  }
  const ordered = sortScorecards(reports.map((r) => r.overall)).map((c) => reports.find((r) => r.model === c.model)!);
  out.push("", "hard flips");
  for (const r of ordered) out.push(formatFlips(r, cap));
  return out.join("\n");
}

export function runAnswererReport(
  args: AnswererReportArgs,
  deps: { rootDir?: string; log?: (msg: string) => void } = {},
): AnswererReportOutcome {
  const rootDir = deps.rootDir ?? ANSWERER_EVAL_ROOT;
  const log = deps.log ?? console.log;
  const gold = loadGold(args.run, rootDir);
  const files = loadAllCandidateResults(args.run, rootDir);
  if (files.length === 0) {
    throw new Error(`no results for run "${args.run}": run "bench answerer run --run ${args.run} --models ..." first`);
  }
  const models = files.map((f) => buildModelReport(gold.cases, f));
  const text = formatReport(args.run, gold.cases.length, models);
  log(text);
  return { run: args.run, goldCases: gold.cases.length, models, text };
}
