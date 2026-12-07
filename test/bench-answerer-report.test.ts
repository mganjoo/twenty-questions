import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CandidateCaseResult,
  type CandidateResultFile,
  type EvalBucket,
  type GoldCase,
  type GoldFile,
  type Scorecard,
  answererEvalPaths,
  buildModelReport,
  formatFlips,
  formatRate,
  formatReport,
  isHardFlip,
  parseAnswererArgs,
  percentile,
  runAnswerer,
  scorecard,
  sortScorecards,
} from "../src/bench/answerer";
import type { Answer } from "../src/engine/rules";
import { emptyUsage } from "../src/engine/types";

function gold(id: string, expect: Answer[], bucket: EvalBucket = "simple_factual"): GoldCase {
  return {
    id,
    target: { id: "tiger", title: "Tiger", category: "animal" },
    article: "tiger",
    articleSource: "private",
    bucket,
    history: [],
    question: `question ${id}?`,
    source: { run: "r", gameId: "g", turn: 1, disagreement: "none", notSureRate: 0 },
    expect,
    adjudication: "unanimous",
  };
}

function result(caseId: string, answer: Answer, opts: { ms?: number; cost?: number; unseen?: number[] } = {}): CandidateCaseResult {
  return {
    caseId,
    answer,
    reason: "",
    cited: [],
    citedUnseen: opts.unseen ?? [],
    commands: 0,
    durationMs: opts.ms ?? 100,
    usage: { ...emptyUsage(), calls: 1, cost: opts.cost ?? 0.001 },
  };
}

function file(model: string, results: CandidateCaseResult[]): CandidateResultFile {
  return {
    run: "t",
    model,
    modelSlug: model,
    updatedAt: "",
    cost: 0,
    results: Object.fromEntries(results.map((r) => [r.caseId, r])),
  };
}

function card(model: string, flips: [number, number], acc: [number, number], avgCost: number | null): Scorecard {
  const empty = { hits: 0, total: 0 };
  return {
    model,
    answered: acc[1],
    hardFlip: { hits: flips[0], total: flips[1] },
    accuracy: { hits: acc[0], total: acc[1] },
    dodge: empty,
    falseInvalid: empty,
    invalidCatch: empty,
    citedUnseen: empty,
    p50Ms: null,
    p95Ms: null,
    avgCost,
  };
}

describe("answerer report metrics", () => {
  const cases = [
    gold("y1", ["yes"]),
    gold("y2", ["yes"]),
    gold("n1", ["no"]),
    gold("soft", ["yes", "not_sure"]),
    gold("inv", ["invalid_question"]),
    gold("inv2", ["invalid_question", "not_sure"]),
  ];
  const pairs = [
    { gold: cases[0]!, result: result("y1", "no", { ms: 100, cost: 0.002, unseen: [3] }) }, // flip
    { gold: cases[1]!, result: result("y2", "not_sure", { ms: 200 }) }, // dodge
    { gold: cases[2]!, result: result("n1", "invalid_question", { ms: 300 }) }, // false invalid
    { gold: cases[3]!, result: result("soft", "no", { ms: 400 }) }, // wrong but not a hard flip
    { gold: cases[4]!, result: result("inv", "invalid_question", { ms: 500 }) }, // caught
    { gold: cases[5]!, result: result("inv2", "not_sure", { ms: 600 }) }, // correct, not in catch denominator
  ];
  const c = scorecard("m", pairs);

  it("hard flip rate counts only unambiguous yes/no answered the opposite", () => {
    expect(c.hardFlip).toEqual({ hits: 1, total: 3 });
    expect(isHardFlip(["yes", "not_sure"], "no")).toBe(false);
    expect(isHardFlip(["no"], "not_sure")).toBe(false);
    expect(isHardFlip(["no"], "yes")).toBe(true);
  });

  it("overall accuracy is expect.includes(answer) over all cases", () => {
    expect(c.accuracy).toEqual({ hits: 2, total: 6 });
  });

  it("dodge rate is not_sure on unambiguous cases", () => {
    expect(c.dodge).toEqual({ hits: 1, total: 3 });
  });

  it("false-invalid rate is invalid_question on cases where it isn't acceptable", () => {
    expect(c.falseInvalid).toEqual({ hits: 1, total: 4 });
  });

  it("invalid-catch rate covers only exactly-invalid gold", () => {
    expect(c.invalidCatch).toEqual({ hits: 1, total: 1 });
  });

  it("citedUnseen rate is turns with any unseen citation", () => {
    expect(c.citedUnseen).toEqual({ hits: 1, total: 6 });
  });

  it("latency percentiles and avg cost", () => {
    expect(c.p50Ms).toBe(300);
    expect(c.p95Ms).toBe(600);
    expect(c.avgCost).toBeCloseTo((0.002 + 5 * 0.001) / 6);
    expect(percentile([], 50)).toBeNull();
    expect(percentile([7], 95)).toBe(7);
  });

  it("empty denominators print as -", () => {
    const none = scorecard("m", [{ gold: gold("s", ["yes", "no"]), result: result("s", "yes") }]);
    expect(none.hardFlip.total).toBe(0);
    expect(formatRate(none.hardFlip)).toBe("-");
    expect(formatRate(none.dodge)).toBe("-");
    expect(formatRate(none.invalidCatch)).toBe("-");
    expect(formatRate(none.accuracy)).toBe("100.0%");
    const empty = scorecard("m", []);
    expect(formatRate(empty.accuracy)).toBe("-");
    expect(empty.avgCost).toBeNull();
    expect(empty.p50Ms).toBeNull();
  });
});

describe("answerer report sort order", () => {
  it("sorts by flip rate asc, then accuracy desc, then cost asc, with empty rates last", () => {
    const sorted = sortScorecards([
      card("expensive", [0, 10], [9, 10], 0.01),
      card("flippy", [3, 10], [10, 10], 0.0001),
      card("cheap", [0, 10], [9, 10], 0.001),
      card("accurate", [0, 10], [10, 10], 0.05),
      card("nodata", [0, 0], [0, 0], null),
    ]);
    expect(sorted.map((s) => s.model)).toEqual(["accurate", "cheap", "expensive", "flippy", "nodata"]);
  });
});

describe("answerer report flip examples", () => {
  it("lists every flip but prints at most the cap, with +N more", () => {
    const cases = Array.from({ length: 13 }, (_, i) => gold(`c${i}`, ["yes"]));
    const report = buildModelReport(cases, file("m", cases.map((g) => result(g.id, "no"))));
    expect(report.flips).toHaveLength(13);
    expect(report.flips[0]).toEqual({ caseId: "c0", question: "question c0?", target: "Tiger", expected: ["yes"], got: "no" });
    const text = formatFlips(report, 10);
    expect(text.split("\n").filter((l) => l.startsWith("  - "))).toHaveLength(10);
    expect(text).toContain("+3 more");
    expect(formatFlips(buildModelReport(cases.slice(0, 2), file("m", cases.slice(0, 2).map((g) => result(g.id, "no")))))).not.toContain("more");
  });

  it("per-bucket scorecards split by gold bucket and skip unanswered cases", () => {
    const cases = [gold("a", ["yes"], "nuance_trap"), gold("b", ["no"], "compound_or"), gold("c", ["no"], "compound_or")];
    const report = buildModelReport(cases, file("m", [result("a", "no"), result("b", "no")]));
    expect(report.overall.answered).toBe(2);
    expect(report.buckets.nuance_trap.hardFlip).toEqual({ hits: 1, total: 1 });
    expect(report.buckets.compound_or.accuracy).toEqual({ hits: 1, total: 1 });
    expect(formatRate(report.buckets.human_shorthand_invalid.accuracy)).toBe("-");
    const text = formatReport("t", 3, [report]);
    expect(text).toContain("overall");
    expect(text).toContain("human_shorthand_invalid");
  });
});

describe("bench answerer report command", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("parses --run and rejects a missing one", () => {
    expect(parseAnswererArgs(["report", "--run", "v1"])).toEqual({ command: "report", run: "v1" });
    expect(() => parseAnswererArgs(["report"])).toThrow(/--run is required/);
  });

  it("reads gold.json and results/ and prints the scorecard", async () => {
    const root = mkdtempSync(join(tmpdir(), "tq-ans-report-"));
    dirs.push(root);
    const p = answererEvalPaths(root);
    mkdirSync(p.resultsDir("v1"), { recursive: true });
    const g: GoldFile = {
      run: "v1",
      models: [],
      generatedAt: "",
      stats: { totalCases: 2, goldCases: 2, unanimous: 2, verified: 0, humanAdjudicated: 0, pendingReview: 0, incomplete: 0 },
      cases: [gold("a", ["yes"]), gold("b", ["no"])],
    };
    writeFileSync(p.gold("v1"), JSON.stringify(g));
    writeFileSync(p.resultFile("v1", "good"), JSON.stringify(file("good", [result("a", "yes"), result("b", "no")])));
    writeFileSync(p.resultFile("v1", "bad"), JSON.stringify(file("bad", [result("a", "no"), result("b", "no")])));
    const lines: string[] = [];
    const out = await runAnswerer(
      { command: "report", run: "v1" },
      { createBenchChat: () => { throw new Error("no chat"); }, rootDir: root, log: (m) => lines.push(m) },
    );
    expect("text" in out).toBe(true);
    const text = lines.join("\n");
    const overall = text.split("\n\n")[1]!;
    expect(overall.indexOf("good")).toBeLessThan(overall.indexOf("bad"));
    expect(text).toContain("bad: 1 hard flip");
    expect(text).toContain("good: 0 hard flips");
  });

  it("reports legacy bare-model results side-by-side with @effort and --tier standard configs", async () => {
    const root = mkdtempSync(join(tmpdir(), "tq-ans-report-effort-"));
    dirs.push(root);
    const p = answererEvalPaths(root);
    mkdirSync(p.resultsDir("v1"), { recursive: true });
    const g: GoldFile = {
      run: "v1",
      models: [],
      generatedAt: "",
      stats: { totalCases: 2, goldCases: 2, unanimous: 2, verified: 0, humanAdjudicated: 0, pendingReview: 0, incomplete: 0 },
      cases: [gold("a", ["yes"]), gold("b", ["no"])],
    };
    writeFileSync(p.gold("v1"), JSON.stringify(g));

    // Legacy bare-model file (no effort/tier fields, shaped like existing v1 results).
    const bare: CandidateResultFile = {
      run: "v1",
      model: "google/gemini-3.8-flash",
      modelSlug: "google-gemini-3.8-flash",
      updatedAt: "2026-12-05T00:00:00.000Z",
      cost: 0.02,
      results: {
        a: result("a", "yes", { ms: 24000, cost: 0.01 }),
        b: result("b", "no", { ms: 26000, cost: 0.01 }),
      },
    };
    // Same model at @low (faster, cheaper, 0 flips).
    const low: CandidateResultFile = {
      run: "v1",
      model: "google/gemini-3.8-flash",
      effort: "low",
      modelSlug: "google-gemini-3.8-flash--low",
      updatedAt: "2026-12-06T00:00:00.000Z",
      cost: 0.004,
      results: {
        a: result("a", "yes", { ms: 2000, cost: 0.002 }),
        b: result("b", "no", { ms: 2500, cost: 0.002 }),
      },
    };
    // Same model at @low + standard tier (faster, 0 flips, slightly higher cost).
    const lowStd: CandidateResultFile = {
      run: "v1",
      model: "google/gemini-3.8-flash",
      effort: "low",
      tier: "standard",
      modelSlug: "google-gemini-3.8-flash--low--standard",
      updatedAt: "2026-12-06T00:00:00.000Z",
      cost: 0.006,
      results: {
        a: result("a", "yes", { ms: 1200, cost: 0.003 }),
        b: result("b", "no", { ms: 1500, cost: 0.003 }),
      },
    };
    // Same model at @none (1 hard flip on case a).
    const none: CandidateResultFile = {
      run: "v1",
      model: "google/gemini-3.8-flash",
      effort: "none",
      modelSlug: "google-gemini-3.8-flash--none",
      updatedAt: "2026-12-06T00:00:00.000Z",
      cost: 0.002,
      results: {
        a: result("a", "no", { ms: 800, cost: 0.001 }),
        b: result("b", "no", { ms: 900, cost: 0.001 }),
      },
    };

    writeFileSync(p.resultFile("v1", bare.modelSlug), JSON.stringify(bare));
    writeFileSync(p.resultFile("v1", low.modelSlug), JSON.stringify(low));
    writeFileSync(p.resultFile("v1", lowStd.modelSlug), JSON.stringify(lowStd));
    writeFileSync(p.resultFile("v1", none.modelSlug), JSON.stringify(none));

    const lines: string[] = [];
    const out = await runAnswerer(
      { command: "report", run: "v1" },
      { createBenchChat: () => { throw new Error("no chat"); }, rootDir: root, log: (m) => lines.push(m) },
    );
    expect("models" in out).toBe(true);
    const text = lines.join("\n");
    const overall = text.split("\n\n")[1]!;

    // Sorted by flip rate asc, accuracy desc, cost asc -> @low ($0.002), @low [standard] ($0.003), bare ($0.01), @none (50% flip).
    const idxLow = overall.indexOf("google/gemini-3.8-flash@low  ");
    const idxLowStd = overall.indexOf("google/gemini-3.8-flash@low [standard]");
    const idxBare = overall.indexOf("google/gemini-3.8-flash  ");
    const idxNone = overall.indexOf("google/gemini-3.8-flash@none");
    expect(idxLow).toBeGreaterThan(-1);
    expect(idxLowStd).toBeGreaterThan(idxLow);
    expect(idxBare).toBeGreaterThan(idxLowStd);
    expect(idxNone).toBeGreaterThan(idxBare);

    // Hard flips section prints distinct headings for each config without collapsing on bare model name.
    expect(text).toContain("google/gemini-3.8-flash@low: 0 hard flips");
    expect(text).toContain("google/gemini-3.8-flash@low [standard]: 0 hard flips");
    expect(text).toContain("google/gemini-3.8-flash: 0 hard flips");
    expect(text).toContain("google/gemini-3.8-flash@none: 1 hard flip");
  });
});
