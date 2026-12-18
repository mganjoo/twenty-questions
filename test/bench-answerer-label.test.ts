import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AnswererEvalCase,
  type CandidateResultFile,
  DEFAULT_LABEL_BUDGET,
  DEFAULT_LABEL_CONCURRENCY,
  DEFAULT_LABEL_MODELS,
  DEFAULT_RUN_BUDGET,
  DEFAULT_RUN_CONCURRENCY,
  type GoldFile,
  type LabelsFile,
  type ReviewFile,
  answererEvalPaths,
  buildGoldAndReview,
  evaluateAnswererCase,
  formatCandidateLabel,
  loadAllCandidateResults,
  loadCandidateResult,
  loadCaseArticle,
  loadGold,
  loadLabels,
  loadReview,
  mergeReviewIntoGold,
  modelSlug,
  parseAnswererArgs,
  runAnswerer,
  runAnswererEval,
  runAnswererLabel,
  validateExpectList,
} from "../src/bench/answerer";
import type { ChatClient, ChatRequest, ChatResponse, Message } from "../src/engine/chat";
import { emptyUsage } from "../src/engine/types";

const tempDirs: string[] = [];
function makeTempDir(prefix = "tq-ans-label-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeCase(overrides: Partial<AnswererEvalCase> & { id: string }): AnswererEvalCase {
  return {
    target: { id: "marie-curie", title: "Marie Curie", category: "person" },
    article: "marie-curie.md",
    articleSource: "private",
    bucket: "simple_factual",
    history: [],
    question: "Was she born in Poland?",
    source: {
      run: "main",
      gameId: "g1",
      turn: 1,
      disagreement: "none",
      notSureRate: 0,
    },
    ...overrides,
  };
}

type AssistantMessage = Extract<Message, { role: "assistant" }>;

function makeFakeChat(
  responder: (req: ChatRequest, callIndex: number) => AssistantMessage | string,
  costPerCall = 0.01,
): { client: ChatClient; requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  const client: ChatClient = {
    async chat(req: ChatRequest): Promise<ChatResponse> {
      const idx = requests.length;
      requests.push(req);
      const out = responder(req, idx);
      const message: AssistantMessage = typeof out === "string" ? { role: "assistant", content: out } : out;
      return {
        message,
        finishReason: message.tool_calls?.length ? "tool_calls" : "stop",
        usage: { ...emptyUsage(), calls: 1, promptTokens: 120, completionTokens: 30, cost: costPerCall },
      };
    },
  };
  return { client, requests };
}

function failingCreateBenchChat() {
  return () => {
    throw new Error("createBenchChat should not be called");
  };
}

describe("parseAnswererArgs (label and run)", () => {
  it("parses label defaults and custom options", () => {
    const def = parseAnswererArgs(["--", "label", "--run", "v1"]);
    expect(def).toEqual({
      command: "label",
      run: "v1",
      models: [...DEFAULT_LABEL_MODELS],
      budget: DEFAULT_LABEL_BUDGET,
      concurrency: DEFAULT_LABEL_CONCURRENCY,
      route: undefined,
      applyReview: false,
    });

    const custom = parseAnswererArgs([
      "label",
      "--run",
      "v2",
      "--models",
      "a/m1, b/m2, a/m1, c/m3",
      "--budget",
      "4.5",
      "--concurrency",
      "3",
      "--route",
      "google=google",
      "--apply-review",
    ]);
    expect(custom).toEqual({
      command: "label",
      run: "v2",
      models: ["a/m1", "b/m2", "c/m3"],
      budget: 4.5,
      concurrency: 3,
      route: "google=google",
      applyReview: true,
    });
  });

  it("parses run defaults and custom options", () => {
    const def = parseAnswererArgs(["run", "--run", "v1", "--models", "anthropic/claude-haiku-5.5, google/gemini-4-hydrogen"]);
    expect(def).toEqual({
      command: "run",
      run: "v1",
      models: ["anthropic/claude-haiku-5.5", "google/gemini-4-hydrogen"],
      budget: DEFAULT_RUN_BUDGET,
      concurrency: DEFAULT_RUN_CONCURRENCY,
      route: undefined,
    });

    const custom = parseAnswererArgs([
      "--",
      "run",
      "--run",
      "v1",
      "--models",
      "m/a@low,m/a@low,m/b@none,m/c",
      "--tier",
      "standard",
      "--budget",
      "2.25",
      "--concurrency",
      "4",
      "--route",
      "anthropic=anthropic",
    ]);
    expect(custom).toEqual({
      command: "run",
      run: "v1",
      models: ["m/a@low", "m/b@none", "m/c"],
      tier: "standard",
      budget: 2.25,
      concurrency: 4,
      route: "anthropic=anthropic",
    });
  });

  it("rejects invalid label and run CLI flags", () => {
    expect(() => parseAnswererArgs(["--run", "v1"])).toThrow(/missing answerer subcommand/);
    expect(() => parseAnswererArgs(["label"])).toThrow(/--run is required/);
    expect(() => parseAnswererArgs(["label", "--run", "../bad"])).toThrow(/invalid --run name/);
    expect(() => parseAnswererArgs(["label", "--run", "v1", "--models", "only/one"])).toThrow(/at least 2 distinct judge models/);
    expect(() => parseAnswererArgs(["label", "--run", "v1", "--budget=-1"])).toThrow(/--budget must be a positive number/);
    expect(() => parseAnswererArgs(["label", "--run", "v1", "--concurrency", "0"])).toThrow(/--concurrency must be a positive integer/);

    expect(() => parseAnswererArgs(["run", "--models", "a/b"])).toThrow(/--run is required/);
    expect(() => parseAnswererArgs(["run", "--run", "v1"])).toThrow(/--models is required/);
    expect(() => parseAnswererArgs(["run", "--run", "v1", "--models", " , "])).toThrow(/--models is required/);
    expect(() => parseAnswererArgs(["run", "--run", "v1", "--models", "a/b@turbo"])).toThrow(/invalid reasoning effort "turbo"/);
    expect(() => parseAnswererArgs(["run", "--run", "v1", "--models", "@low"])).toThrow(/missing model before "@"/);
    expect(() => parseAnswererArgs(["run", "--run", "v1", "--models", "a/b", "--tier", "flex"])).toThrow(/invalid --tier "flex"/);
    expect(() => parseAnswererArgs(["run", "--run", "v1", "--models", "a/b", "--budget", "0"])).toThrow(/--budget must be a positive number/);
  });
});

describe("article loading and Turn-N LlmAnswerer evaluation", () => {
  it("loads articles from private or evals directories based on articleSource and blocks traversal", () => {
    const dir = makeTempDir();
    const privateDir = join(dir, "private-articles");
    const evalsDir = join(dir, "evals-articles");
    mkdirSync(privateDir, { recursive: true });
    mkdirSync(evalsDir, { recursive: true });
    writeFileSync(join(privateDir, "curie.md"), "# Marie Curie\nBorn in Warsaw, Poland.\n");
    writeFileSync(join(evalsDir, "snap.md"), "# Snapshot\nEval article text.\n");

    const cache = new Map<string, string>();
    const privText = loadCaseArticle(
      { id: "c1", article: "curie.md", articleSource: "private" },
      { privateArticlesDir: privateDir, evalsArticlesDir: evalsDir, cache },
    );
    expect(privText).toContain("Warsaw, Poland");

    const evalText = loadCaseArticle(
      { id: "c2", article: "snap.md", articleSource: "evals" },
      { privateArticlesDir: privateDir, evalsArticlesDir: evalsDir, cache },
    );
    expect(evalText).toContain("Eval article text");
    expect(cache.size).toBe(2);

    expect(() =>
      loadCaseArticle(
        { id: "c3", article: "../secret.md", articleSource: "private" },
        { privateArticlesDir: privateDir, evalsArticlesDir: evalsDir },
      ),
    ).toThrow(/invalid article filename/);

    expect(() =>
      loadCaseArticle(
        { id: "c4", article: "missing.md", articleSource: "private" },
        { privateArticlesDir: privateDir, evalsArticlesDir: evalsDir },
      ),
    ).toThrow(/missing article "missing.md"/);

    // Falls back to archived season-*/articles directories (newest season first) when rotated out of active articles.
    const s2Dir = join(dir, "season-2", "articles");
    const s3Dir = join(dir, "season-3", "articles");
    mkdirSync(s2Dir, { recursive: true });
    mkdirSync(s3Dir, { recursive: true });
    writeFileSync(join(s2Dir, "rotated.md"), "# Rotated\nSeason 2 copy.\n");
    writeFileSync(join(s3Dir, "rotated.md"), "# Rotated\nSeason 3 copy.\n");
    const archivedText = loadCaseArticle(
      { id: "c5", article: "rotated.md", articleSource: "private" },
      { privateArticlesDir: privateDir, evalsArticlesDir: evalsDir },
    );
    expect(archivedText).toContain("Season 3 copy");
  });

  it("restores Turn-N history without private reasoning and tracks bash commands and citedUnseen", async () => {
    const article = "# Marie Curie\nBorn in Warsaw, Poland in 1867.\nWon two Nobel Prizes.\n";
    const evalCase = makeCase({
      id: "turn3",
      history: [
        // Runtime cast with extra `reason` verifies evaluateAnswererCase strips reasoning defensively.
        { q: "Is this a person?", a: "yes", reason: "SECRET REASON" } as { q: string; a: "yes" },
        { q: "Are they still alive?", a: "no" },
      ],
      question: "Did they win more than one Nobel Prize?",
    });

    // Model 1 uses bash tool to read /article.md, then cites [L3] -> commands=1, cited=[3], citedUnseen=[].
    const withTool = makeFakeChat((req) => {
      const hasToolMsg = req.messages.some((m) => m.role === "tool");
      if (!hasToolMsg) {
        return {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "tc1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "cat -n /article.md" }) } }],
        };
      }
      return "Yes\nShe won two Nobel Prizes [L3].";
    }, 0.02);

    const res1 = await evaluateAnswererCase({
      chat: withTool.client,
      model: "anthropic/claude-opus-5.5",
      evalCase,
      article,
    });

    expect(res1.answer).toBe("yes");
    expect(res1.commands).toBe(1);
    expect(res1.cited).toEqual([3]);
    expect(res1.citedUnseen).toEqual([]);
    expect(res1.usage.calls).toBe(2);
    expect(res1.usage.cost).toBeCloseTo(0.04, 6);
    expect(res1.durationMs).toBeGreaterThanOrEqual(0);

    // Check exact Turn-N restored messages on the initial request.
    const firstReq = withTool.requests[0]!;
    expect(firstReq.messages.map((m) => ({ role: m.role, content: m.content }))).toEqual([
      { role: "system", content: expect.stringContaining("Marie Curie") },
      { role: "user", content: "Is this a person?" },
      { role: "assistant", content: "Yes" },
      { role: "user", content: "Are they still alive?" },
      { role: "assistant", content: "No" },
      { role: "user", content: "Did they win more than one Nobel Prize?" },
    ]);
    expect(JSON.stringify(firstReq.messages)).not.toContain("SECRET REASON");

    // Model 2 cites [L2] without calling bash -> commands=0, cited=[2], citedUnseen=[2].
    const noTool = makeFakeChat(() => "Yes\nBorn in Poland [L2].", 0.01);
    const res2 = await evaluateAnswererCase({
      chat: noTool.client,
      model: "google/gemini-4-hydrogen",
      effort: "low",
      tier: "standard",
      evalCase,
      article,
    });
    expect(res2.answer).toBe("yes");
    expect(res2.commands).toBe(0);
    expect(res2.cited).toEqual([2]);
    expect(res2.citedUnseen).toEqual([2]);
    expect(noTool.requests[0]!.reasoningEffort).toBe("low");
    expect(noTool.requests[0]!.tier).toBe("standard");
  });
});

describe("consensus, split, and human review merge logic", () => {
  const judges = ["m/j1", "m/j2", "m/j3"];

  function judgeAns(model: string, answer: "yes" | "no" | "not_sure" | "invalid_question", cited: number[] = [1]) {
    return {
      model,
      answer,
      reason: `${model} says ${answer} [L${cited[0]}]`,
      cited,
      citedUnseen: [],
      commands: 1,
      durationMs: 50,
      usage: { ...emptyUsage(), calls: 1, cost: 0.01 },
    };
  }

  it("handles unanimous consensus, pre-verified snapshots, splits, incomplete cases, and preserves review edits", () => {
    const cases: AnswererEvalCase[] = [
      makeCase({ id: "c-unanimous", question: "Was she born in Poland?" }),
      makeCase({ id: "c-verified", question: "what year", articleSource: "evals", bucket: "human_shorthand_invalid", expect: ["invalid_question"] }),
      makeCase({ id: "c-split-pending", question: "Was she French?" }),
      makeCase({ id: "c-split-adjudicated", question: "Is she famous for medicine?" }),
      makeCase({ id: "c-incomplete", question: "Did she teach in Paris?" }),
    ];

    const labels: LabelsFile = {
      run: "v1",
      models: judges,
      updatedAt: "2026-12-06T00:00:00.000Z",
      cost: 0.1,
      cases: {
        "c-unanimous": {
          "m/j1": judgeAns("m/j1", "yes", [2]),
          "m/j2": judgeAns("m/j2", "yes", [2]),
          "m/j3": judgeAns("m/j3", "yes", [2]),
        },
        "c-split-pending": {
          "m/j1": judgeAns("m/j1", "yes", [4]),
          "m/j2": judgeAns("m/j2", "no", [2]),
          "m/j3": judgeAns("m/j3", "not_sure", [2]),
        },
        "c-split-adjudicated": {
          "m/j1": judgeAns("m/j1", "no", [5]),
          "m/j2": judgeAns("m/j2", "not_sure", [5]),
          "m/j3": judgeAns("m/j3", "no", [5]),
        },
        "c-incomplete": {
          "m/j1": judgeAns("m/j1", "yes", [6]),
          "m/j2": judgeAns("m/j2", "yes", [6]),
          // m/j3 missing
        },
      },
    };

    const existingReview: ReviewFile = {
      run: "v1",
      models: judges,
      generatedAt: "2026-12-06T00:00:00.000Z",
      instructions: "",
      entries: [
        {
          ...cases[3]!,
          judges: {},
          expect: ["no", "not_sure", "no"], // duplicate deduped
          note: "Borderline because radiation therapy relates to medicine",
        },
      ],
    };

    const { gold, review } = buildGoldAndReview({
      run: "v1",
      models: judges,
      cases,
      labels,
      existingReview,
    });

    expect(gold.stats).toEqual({
      totalCases: 5,
      goldCases: 3,
      unanimous: 1,
      verified: 1,
      humanAdjudicated: 1,
      pendingReview: 1,
      incomplete: 1,
    });

    expect(gold.cases.map((c) => [c.id, c.adjudication, c.expect])).toEqual([
      ["c-unanimous", "unanimous", ["yes"]],
      ["c-verified", "verified", ["invalid_question"]],
      ["c-split-adjudicated", "human", ["no", "not_sure"]],
    ]);
    expect(gold.cases[2]!.note).toBe("Borderline because radiation therapy relates to medicine");

    // review.json includes both split cases (preserving human adjudication on c-split-adjudicated), NOT incomplete or unanimous.
    expect(review.entries.map((e) => [e.id, e.expect])).toEqual([
      ["c-split-pending", []],
      ["c-split-adjudicated", ["no", "not_sure"]],
    ]);
    expect(review.entries[0]!.judges["m/j1"]).toMatchObject({ answer: "yes", cited: [4] });
    expect(review.entries[0]!.judges["m/j2"]).toMatchObject({ answer: "no", cited: [2] });
    expect(review.entries[0]!.judges["m/j3"]).toMatchObject({ answer: "not_sure", cited: [2] });
  });

  it("merges added, updated, and cleared review entries into gold.json and rejects invalid answers", () => {
    const c1 = makeCase({ id: "c1" });
    const c2 = makeCase({ id: "c2", question: "Split question?" });
    const c3 = makeCase({ id: "c3", question: "Previously adjudicated?" });

    const gold: GoldFile = {
      run: "v1",
      models: judges,
      generatedAt: "2026-12-06T00:00:00.000Z",
      stats: { totalCases: 3, goldCases: 2, unanimous: 1, verified: 0, humanAdjudicated: 1, pendingReview: 1, incomplete: 0 },
      cases: [
        { ...c1, expect: ["yes"], adjudication: "unanimous" },
        { ...c3, expect: ["no"], adjudication: "human" },
      ],
    };

    const review: ReviewFile = {
      run: "v1",
      models: judges,
      generatedAt: "2026-12-06T00:00:00.000Z",
      instructions: "",
      entries: [
        { ...c2, judges: { "m/j1": { answer: "yes", reason: "r1", cited: [1], citedUnseen: [] } }, expect: ["yes", "not_sure"], note: "borderline" },
        { ...c3, judges: {}, expect: [] }, // cleared -> should be removed from gold
      ],
    };

    const merged = mergeReviewIntoGold(gold, review);
    expect(merged.added).toBe(1);
    expect(merged.removed).toBe(1);
    expect(merged.updated).toBe(0);
    expect(merged.pendingReview).toBe(1);
    expect(merged.changed).toBe(true);
    expect(merged.gold.cases.map((c) => [c.id, c.adjudication, c.expect])).toEqual([
      ["c1", "unanimous", ["yes"]],
      ["c2", "human", ["yes", "not_sure"]],
    ]);
    expect(merged.gold.stats.humanAdjudicated).toBe(1);
    expect(merged.gold.stats.pendingReview).toBe(1);

    expect(() => validateExpectList(["yess"], "c2")).toThrow(/invalid expect value "yess" for case "c2"/);
  });
});

describe("runAnswererLabel and runAnswererEval end-to-end (resumability, budget, review merge)", () => {
  function setupRunFixture(run = "v1") {
    const dir = makeTempDir();
    const rootDir = join(dir, "answerer-eval");
    const privateArticlesDir = join(dir, "private-articles");
    const evalsArticlesDir = join(dir, "evals-articles");
    mkdirSync(privateArticlesDir, { recursive: true });
    mkdirSync(evalsArticlesDir, { recursive: true });

    writeFileSync(join(privateArticlesDir, "curie.md"), "# Marie Curie\nBorn in Poland.\nWon two Nobel Prizes.\nLived in France.\n");
    writeFileSync(join(evalsArticlesDir, "snap.md"), "# Snapshot Target\nLine two content.\n");

    const cases: AnswererEvalCase[] = [
      makeCase({
        id: "case-unanimous",
        article: "curie.md",
        articleSource: "private",
        bucket: "context_followup",
        history: [{ q: "Is this a scientist?", a: "yes" }],
        question: "Did she win two Nobel Prizes?",
      }),
      makeCase({
        id: "case-split-1",
        article: "curie.md",
        articleSource: "private",
        bucket: "nuance_trap",
        question: "Was she French?",
      }),
      makeCase({
        id: "case-split-2",
        article: "curie.md",
        articleSource: "private",
        bucket: "absence_negative",
        question: "Did she live in Brazil?",
      }),
      makeCase({
        id: "case-verified",
        target: { id: "snap", title: "Snapshot Target", category: "place" },
        article: "snap.md",
        articleSource: "evals",
        bucket: "human_shorthand_invalid",
        question: "what year was it made",
        expect: ["invalid_question"],
      }),
    ];

    const p = answererEvalPaths(rootDir);
    mkdirSync(p.runDir(run), { recursive: true });
    writeFileSync(p.cases(run), JSON.stringify(cases, null, 2));

    return { dir, rootDir, privateArticlesDir, evalsArticlesDir, cases, p };
  }

  it("enforces --budget, resumes cleanly without re-running cached judge calls, and applies review edits", async () => {
    const { rootDir, privateArticlesDir, evalsArticlesDir, p } = setupRunFixture("v1");
    const judgeModels = ["judge/a", "judge/b", "judge/c"];

    const responder = (req: ChatRequest) => {
      const lastUser = [...req.messages].reverse().find((m) => m.role === "user")?.content ?? "";
      if (lastUser.includes("Nobel")) return "Yes\nLine 3 states two Nobel Prizes [L3].";
      if (lastUser.includes("French")) {
        // 2-1 split: judge/a says Yes, judge/b says No, judge/c says Not sure
        if (req.model === "judge/a") return "Yes\nLived in France [L4].";
        if (req.model === "judge/b") return "No\nBorn in Poland [L2].";
        return "Not sure\nBorn in Poland [L2], lived in France [L4].";
      }
      if (lastUser.includes("Brazil")) {
        // Split: judge/a says Not sure, others say No
        if (req.model === "judge/a") return "Not sure\nNot mentioned [L1].";
        return "No\nNot in article [L1].";
      }
      return "Yes\nFallback [L1].";
    };

    // 3 non-verified cases x 3 judges = 9 total calls @ $0.05 each = $0.45.
    // Run 1 with budget $0.20 and concurrency 1 -> stops after 4 calls ($0.20), case-unanimous complete (3/3), case-split-1 incomplete (1/3).
    const chat1 = makeFakeChat(responder, 0.05);
    const out1 = await runAnswererLabel(
      { command: "label", run: "v1", models: judgeModels, budget: 0.2, concurrency: 1, applyReview: false },
      { createBenchChat: failingCreateBenchChat(), chat: chat1.client, rootDir, privateArticlesDir, evalsArticlesDir, log: () => {} },
    );

    expect(out1.stoppedForBudget).toBe(true);
    expect(out1.judgeCallsMade).toBe(4);
    expect(out1.spent).toBeCloseTo(0.2, 6);
    expect(out1.stats).toEqual({
      totalCases: 4,
      goldCases: 2, // case-unanimous + case-verified (pre-verified skipped judge calls)
      unanimous: 1,
      verified: 1,
      humanAdjudicated: 0,
      pendingReview: 0,
      incomplete: 2,
    });

    // Verify Turn-N history was restored for case-unanimous.
    const nobelReq = chat1.requests.find((r) => r.messages.some((m) => m.content === "Did she win two Nobel Prizes?"))!;
    expect(nobelReq.messages.some((m) => m.role === "user" && m.content === "Is this a scientist?")).toBe(true);
    expect(nobelReq.messages.some((m) => m.role === "assistant" && m.content === "Yes")).toBe(true);

    // Run 2 resumes with budget $1.00 -> runs ONLY the remaining 5 judge calls (skips 4 cached).
    const chat2 = makeFakeChat(responder, 0.05);
    const out2 = await runAnswererLabel(
      { command: "label", run: "v1", models: judgeModels, budget: 1.0, concurrency: 3, applyReview: false },
      { createBenchChat: failingCreateBenchChat(), chat: chat2.client, rootDir, privateArticlesDir, evalsArticlesDir, log: () => {} },
    );

    expect(out2.stoppedForBudget).toBe(false);
    expect(out2.judgeCallsSkipped).toBe(4);
    expect(out2.judgeCallsMade).toBe(5);
    expect(out2.spent).toBeCloseTo(0.25, 6);
    expect(out2.totalCost).toBeCloseTo(0.45, 6);
    expect(out2.stats).toEqual({
      totalCases: 4,
      goldCases: 2,
      unanimous: 1,
      verified: 1,
      humanAdjudicated: 0,
      pendingReview: 2,
      incomplete: 0,
    });

    // Run 3 with everything cached -> zero API calls, does not call createBenchChat.
    const out3 = await runAnswerer(
      { command: "label", run: "v1", models: judgeModels, budget: 1.0, concurrency: 3, applyReview: false },
      { createBenchChat: failingCreateBenchChat(), rootDir, privateArticlesDir, evalsArticlesDir, log: () => {} },
    );
    expect("judgeCallsMade" in out3 && out3.judgeCallsMade).toBe(0);
    expect("judgeCallsSkipped" in out3 && out3.judgeCallsSkipped).toBe(9);

    // Check labels.json and review.json persisted properly.
    const savedLabels = loadLabels("v1", rootDir)!;
    expect(Object.keys(savedLabels.cases)).toHaveLength(3); // case-verified never called judges
    const review = loadReview("v1", rootDir)!;
    expect(review.entries.map((e) => e.id)).toEqual(["case-split-1", "case-split-2"]);

    // Human edits review.json: adjudicates case-split-1 as ["yes", "not_sure"], leaves case-split-2 pending.
    review.entries[0]!.expect = ["yes", "not_sure"];
    review.entries[0]!.note = "Polish-born naturalized French";
    writeFileSync(p.review("v1"), JSON.stringify(review, null, 2));

    // Apply review offline (no chat client / no API keys).
    const applied = await runAnswererLabel(
      { command: "label", run: "v1", models: judgeModels, budget: 1, concurrency: 1, applyReview: true },
      { createBenchChat: failingCreateBenchChat(), rootDir, privateArticlesDir, evalsArticlesDir, log: () => {} },
    );
    expect(applied.spent).toBe(0);
    expect(applied.stats).toEqual({
      totalCases: 4,
      goldCases: 3,
      unanimous: 1,
      verified: 1,
      humanAdjudicated: 1,
      pendingReview: 1,
      incomplete: 0,
    });

    const gold = loadGold("v1", rootDir);
    expect(gold.cases.map((c) => [c.id, c.adjudication, c.expect])).toEqual([
      ["case-unanimous", "unanimous", ["yes"]],
      ["case-split-1", "human", ["yes", "not_sure"]],
      ["case-verified", "verified", ["invalid_question"]],
    ]);
  });

  it("evaluates candidates on gold-only cases, auto-merges review.json, enforces budget, and resumes cleanly", async () => {
    const { rootDir, privateArticlesDir, evalsArticlesDir, p } = setupRunFixture("v1");
    const judgeModels = ["judge/a", "judge/b", "judge/c"];

    // First produce labels + gold (2 gold: case-unanimous, case-verified; 2 pending splits: case-split-1, case-split-2).
    const labelChat = makeFakeChat((req) => {
      const lastUser = [...req.messages].reverse().find((m) => m.role === "user")?.content ?? "";
      if (lastUser.includes("Nobel")) return "Yes\nTwo Nobel Prizes [L3].";
      return req.model === "judge/a" ? "Yes\nReason A [L2]." : "No\nReason B [L2].";
    }, 0.01);

    await runAnswererLabel(
      { command: "label", run: "v1", models: judgeModels, budget: 5, concurrency: 3, applyReview: false },
      { createBenchChat: failingCreateBenchChat(), chat: labelChat.client, rootDir, privateArticlesDir, evalsArticlesDir, log: () => {} },
    );

    // Human edits review.json to adjudicate case-split-1 ONLY (do NOT run --apply-review; `run` should auto-merge it!).
    const review = loadReview("v1", rootDir)!;
    review.entries.find((e) => e.id === "case-split-1")!.expect = ["yes", "not_sure"];
    writeFileSync(p.review("v1"), JSON.stringify(review, null, 2));

    const candidates = ["anthropic/claude-haiku-5.5", "google/gemini-4-hydrogen"];

    // Candidate responder: haiku uses bash tool on Nobel question; hydrogen answers directly.
    const candResponder = (req: ChatRequest): AssistantMessage | string => {
      const lastUser = [...req.messages].reverse().find((m) => m.role === "user")?.content ?? "";
      const hasTool = req.messages.some((m) => m.role === "tool");
      if (req.model === "anthropic/claude-haiku-5.5" && lastUser.includes("Nobel") && !hasTool) {
        return {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "t1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "sed -n '1,4p' /article.md" }) } }],
        };
      }
      if (lastUser.includes("what year")) return "Invalid question\nOpen-ended question.";
      if (lastUser.includes("Nobel")) return "Yes\nTwo Nobel Prizes [L3].";
      return "Not sure\nAmbiguous [L4].";
    };

    // Gold cases after auto-merge = 3 (case-unanimous, case-split-1, case-verified). case-split-2 is SKIPPED!
    // Total calls needed = haiku (4 calls incl. 1 tool loop) + hydrogen (3 calls) = 7 calls @ $0.05 = $0.35.
    // Run 1 with budget $0.20, concurrency 1 -> finishes haiku's 3 cases (4 calls = $0.20) and stops before hydrogen.
    const runChat1 = makeFakeChat(candResponder, 0.05);
    const runOut1 = await runAnswererEval(
      { command: "run", run: "v1", models: candidates, budget: 0.2, concurrency: 1 },
      { createBenchChat: failingCreateBenchChat(), chat: runChat1.client, rootDir, privateArticlesDir, evalsArticlesDir, log: () => {} },
    );

    expect(runOut1.stoppedForBudget).toBe(true);
    expect(runOut1.totalGoldCases).toBe(3);
    expect(runOut1.pendingReviewSkipped).toBe(1);
    expect(runOut1.reviewMerged).toEqual({ added: 1, updated: 0, removed: 0 });
    expect(runOut1.results[0]).toMatchObject({
      model: "anthropic/claude-haiku-5.5",
      modelSlug: "anthropic-claude-haiku-5.5",
      completed: 3,
      totalGold: 3,
      newlyEvaluated: 3,
      skipped: 0,
    });
    expect(runOut1.results[1]).toMatchObject({
      model: "google/gemini-4-hydrogen",
      completed: 0,
      totalGold: 3,
    });

    // Verify unadjudicated split (Brazil) was NEVER sent to any candidate!
    expect(runChat1.requests.some((r) => JSON.stringify(r.messages).includes("Brazil"))).toBe(false);

    // Check haiku's persisted result file details.
    const haikuFile = loadCandidateResult("v1", "anthropic/claude-haiku-5.5", rootDir)!;
    expect(Object.keys(haikuFile.results).sort()).toEqual(["case-split-1", "case-unanimous", "case-verified"]);
    expect(haikuFile.results["case-unanimous"]).toMatchObject({
      caseId: "case-unanimous",
      answer: "yes",
      commands: 1,
      cited: [3],
      citedUnseen: [],
    });
    expect(haikuFile.results["case-split-1"]!.citedUnseen).toEqual([4]); // didn't call bash
    expect(haikuFile.results["case-verified"]!.answer).toBe("invalid_question");

    // Run 2 resumes with budget $1.00 -> skips all 3 haiku cases, evaluates hydrogen's 3 cases.
    const runChat2 = makeFakeChat(candResponder, 0.05);
    const runOut2 = await runAnswerer(
      { command: "run", run: "v1", models: candidates, budget: 1.0, concurrency: 4 },
      { createBenchChat: failingCreateBenchChat(), chat: runChat2.client, rootDir, privateArticlesDir, evalsArticlesDir, log: () => {} },
    );
    expect("totalGoldCases" in runOut2).toBe(true);
    if ("totalGoldCases" in runOut2) {
      expect(runOut2.stoppedForBudget).toBe(false);
      expect(runOut2.results[0]!.newlyEvaluated).toBe(0);
      expect(runOut2.results[0]!.skipped).toBe(3);
      expect(runOut2.results[1]!.newlyEvaluated).toBe(3);
      expect(runOut2.results[1]!.completed).toBe(3);
    }

    // Now adjudicate case-split-2 in review.json and re-run -> ONLY case-split-2 runs for each model (1 new, 3 skipped)!
    const review2 = loadReview("v1", rootDir)!;
    review2.entries.find((e) => e.id === "case-split-2")!.expect = ["no"];
    writeFileSync(p.review("v1"), JSON.stringify(review2, null, 2));

    const runChat3 = makeFakeChat(() => "No\nNot in article [L1].", 0.02);
    const runOut3 = await runAnswererEval(
      { command: "run", run: "v1", models: candidates, budget: 1.0, concurrency: 4 },
      { createBenchChat: failingCreateBenchChat(), chat: runChat3.client, rootDir, privateArticlesDir, evalsArticlesDir, log: () => {} },
    );
    expect(runOut3.totalGoldCases).toBe(4);
    expect(runOut3.pendingReviewSkipped).toBe(0);
    expect(runOut3.reviewMerged).toEqual({ added: 1, updated: 0, removed: 0 });
    expect(runOut3.results[0]!.newlyEvaluated).toBe(1);
    expect(runOut3.results[0]!.skipped).toBe(3);
    expect(runOut3.results[1]!.newlyEvaluated).toBe(1);
    expect(runOut3.results[1]!.skipped).toBe(3);

    // Verify loadAllCandidateResults returns both candidate files cleanly for downstream `report`.
    const allResults: CandidateResultFile[] = loadAllCandidateResults("v1", rootDir);
    expect(allResults.map((r) => r.model)).toEqual([
      "anthropic/claude-haiku-5.5",
      "google/gemini-4-hydrogen",
    ]);
    expect(Object.keys(allResults[0]!.results)).toHaveLength(4);
    expect(Object.keys(allResults[1]!.results)).toHaveLength(4);

    // Re-running when everything is cached requires zero API calls and never invokes createBenchChat.
    const runOut4 = await runAnswererEval(
      { command: "run", run: "v1", models: candidates, budget: 1.0, concurrency: 4 },
      { createBenchChat: failingCreateBenchChat(), rootDir, privateArticlesDir, evalsArticlesDir, log: () => {} },
    );
    expect(runOut4.spent).toBe(0);
    expect(runOut4.results.every((r) => r.newlyEvaluated === 0 && r.skipped === 4)).toBe(true);
  });

  it("guards against model slug collisions and missing gold.json", async () => {
    const { rootDir, privateArticlesDir, evalsArticlesDir } = setupRunFixture("v1");

    await expect(
      runAnswererEval(
        { command: "run", run: "v1", models: ["a/b"], budget: 1, concurrency: 1 },
        { createBenchChat: failingCreateBenchChat(), rootDir, privateArticlesDir, evalsArticlesDir, log: () => {} },
      ),
    ).rejects.toThrow(/no gold\.json/);

    await expect(
      runAnswererEval(
        { command: "run", run: "v1", models: ["foo/bar", "foo-bar"], budget: 1, concurrency: 1 },
        { createBenchChat: failingCreateBenchChat(), rootDir, privateArticlesDir, evalsArticlesDir, log: () => {} },
      ),
    ).rejects.toThrow(/collide on result slug/);

    expect(modelSlug("anthropic/claude-haiku-5.5")).toBe("anthropic-claude-haiku-5.5");
    expect(modelSlug("google/gemini-3.8-flash", "low")).toBe("google-gemini-3.8-flash--low");
    expect(modelSlug("google/gemini-3.8-flash", "none")).toBe("google-gemini-3.8-flash--none");
    expect(modelSlug("google/gemini-3.8-flash", "low", "standard")).toBe("google-gemini-3.8-flash--low--standard");
    expect(modelSlug("google/gemini-3.8-flash", undefined, "standard")).toBe("google-gemini-3.8-flash--standard");
    expect(formatCandidateLabel("google/gemini-3.8-flash")).toBe("google/gemini-3.8-flash");
    expect(formatCandidateLabel("google/gemini-3.8-flash", "low")).toBe("google/gemini-3.8-flash@low");
    expect(formatCandidateLabel("google/gemini-3.8-flash", "low", "standard")).toBe("google/gemini-3.8-flash@low [standard]");
    expect(formatCandidateLabel("google/gemini-3.8-flash", undefined, "standard")).toBe("google/gemini-3.8-flash [standard]");
    expect(existsSync(answererEvalPaths(rootDir).gold("v1"))).toBe(false);
  });

  it("supports model@effort and --tier standard in runAnswererEval without colliding with legacy bare-model results", async () => {
    const { rootDir, privateArticlesDir, evalsArticlesDir, p } = setupRunFixture("v1");
    const gold: GoldFile = {
      run: "v1",
      models: ["judge/a", "judge/b", "judge/c"],
      generatedAt: "2026-12-06T00:00:00.000Z",
      stats: { totalCases: 1, goldCases: 1, unanimous: 1, verified: 0, humanAdjudicated: 0, pendingReview: 0, incomplete: 0 },
      cases: [
        {
          ...makeCase({ id: "c1", article: "curie.md", articleSource: "private", question: "Was she born in Poland?" }),
          expect: ["yes"],
          adjudication: "unanimous",
        },
      ],
    };
    writeFileSync(p.gold("v1"), JSON.stringify(gold, null, 2));

    // Pre-seed a legacy bare-model result file (no effort/tier fields, matching pre-0124 output).
    mkdirSync(p.resultsDir("v1"), { recursive: true });
    const legacyBareFile: CandidateResultFile = {
      run: "v1",
      model: "google/gemini-3.8-flash",
      modelSlug: "google-gemini-3.8-flash",
      updatedAt: "2026-12-05T00:00:00.000Z",
      cost: 0.01,
      results: {
        c1: {
          caseId: "c1",
          answer: "yes",
          reason: "Born in Poland [L2].",
          cited: [2],
          citedUnseen: [],
          commands: 1,
          durationMs: 25000,
          usage: { ...emptyUsage(), calls: 1, cost: 0.01 },
        },
      },
    };
    writeFileSync(p.resultFile("v1", "google-gemini-3.8-flash"), JSON.stringify(legacyBareFile, null, 2));

    // Invalid effort fails upfront before touching createBenchChat.
    await expect(
      runAnswererEval(
        { command: "run", run: "v1", models: ["google/gemini-3.8-flash@turbo"], budget: 1, concurrency: 1 },
        { createBenchChat: failingCreateBenchChat(), rootDir, privateArticlesDir, evalsArticlesDir, log: () => {} },
      ),
    ).rejects.toThrow(/invalid reasoning effort "turbo"/);

    // Run bare (cached), @low, and @none together -> createBenchChat receives stripped bare model once.
    const routedModels: string[][] = [];
    const fake1 = makeFakeChat(() => "Yes\nBorn in Poland [L2].", 0.002);
    const out1 = await runAnswererEval(
      {
        command: "run",
        run: "v1",
        models: [
          "google/gemini-3.8-flash",
          "google/gemini-3.8-flash@low",
          "google/gemini-3.8-flash@none",
          "anthropic/claude-haiku-5.5@low",
        ],
        budget: 1,
        concurrency: 2,
      },
      {
        createBenchChat: (opts) => {
          routedModels.push(opts.models);
          return { chat: fake1.client, summary: "google=openrouter, anthropic=openrouter" };
        },
        rootDir,
        privateArticlesDir,
        evalsArticlesDir,
        log: () => {},
      },
    );

    expect(routedModels).toEqual([["google/gemini-3.8-flash", "anthropic/claude-haiku-5.5"]]);
    expect(out1.models).toEqual([
      "google/gemini-3.8-flash",
      "google/gemini-3.8-flash@low",
      "google/gemini-3.8-flash@none",
      "anthropic/claude-haiku-5.5@low",
    ]);
    expect(out1.results.map((r) => ({ label: r.label, slug: r.modelSlug, newlyEvaluated: r.newlyEvaluated, skipped: r.skipped }))).toEqual([
      { label: "google/gemini-3.8-flash", slug: "google-gemini-3.8-flash", newlyEvaluated: 0, skipped: 1 },
      { label: "google/gemini-3.8-flash@low", slug: "google-gemini-3.8-flash--low", newlyEvaluated: 1, skipped: 0 },
      { label: "google/gemini-3.8-flash@none", slug: "google-gemini-3.8-flash--none", newlyEvaluated: 1, skipped: 0 },
      { label: "anthropic/claude-haiku-5.5@low", slug: "anthropic-claude-haiku-5.5--low", newlyEvaluated: 1, skipped: 0 },
    ]);

    // Bare model was cached, so only the 3 @effort candidates hit the chat client with bare req.model and effort set.
    expect(fake1.requests).toHaveLength(3);
    expect(fake1.requests.map((r) => ({ model: r.model, effort: r.reasoningEffort, tier: r.tier }))).toEqual([
      { model: "google/gemini-3.8-flash", effort: "low", tier: undefined },
      { model: "google/gemini-3.8-flash", effort: "none", tier: undefined },
      { model: "anthropic/claude-haiku-5.5", effort: "low", tier: undefined },
    ]);

    // Verify persisted metadata and that legacy bare file stayed untouched.
    const bareLoaded = loadCandidateResult("v1", "google/gemini-3.8-flash", rootDir)!;
    expect(bareLoaded.model).toBe("google/gemini-3.8-flash");
    expect("effort" in bareLoaded).toBe(false);
    expect("tier" in bareLoaded).toBe(false);
    expect(bareLoaded.results.c1!.durationMs).toBe(25000);

    const lowLoaded = loadCandidateResult("v1", "google/gemini-3.8-flash@low", rootDir)!;
    expect(lowLoaded.model).toBe("google/gemini-3.8-flash");
    expect(lowLoaded.effort).toBe("low");
    expect("tier" in lowLoaded).toBe(false);
    expect(lowLoaded.modelSlug).toBe("google-gemini-3.8-flash--low");

    // Run with --tier standard -> saves separate --standard files and forwards tier: "standard".
    const fake2 = makeFakeChat(() => "Yes\nBorn in Poland [L2].", 0.003);
    const out2 = await runAnswererEval(
      {
        command: "run",
        run: "v1",
        models: ["google/gemini-3.8-flash", "google/gemini-3.8-flash@low"],
        tier: "standard",
        budget: 1,
        concurrency: 2,
      },
      {
        createBenchChat: failingCreateBenchChat(),
        chat: fake2.client,
        rootDir,
        privateArticlesDir,
        evalsArticlesDir,
        log: () => {},
      },
    );

    expect(out2.tier).toBe("standard");
    expect(out2.results.map((r) => ({ label: r.label, slug: r.modelSlug, effort: r.effort, tier: r.tier }))).toEqual([
      { label: "google/gemini-3.8-flash [standard]", slug: "google-gemini-3.8-flash--standard", effort: undefined, tier: "standard" },
      { label: "google/gemini-3.8-flash@low [standard]", slug: "google-gemini-3.8-flash--low--standard", effort: "low", tier: "standard" },
    ]);
    expect(fake2.requests.map((r) => ({ model: r.model, effort: r.reasoningEffort, tier: r.tier }))).toEqual([
      { model: "google/gemini-3.8-flash", effort: undefined, tier: "standard" },
      { model: "google/gemini-3.8-flash", effort: "low", tier: "standard" },
    ]);

    const lowStdLoaded = loadCandidateResult("v1", "google/gemini-3.8-flash@low", rootDir, "standard")!;
    expect(lowStdLoaded.model).toBe("google/gemini-3.8-flash");
    expect(lowStdLoaded.effort).toBe("low");
    expect(lowStdLoaded.tier).toBe("standard");
    expect(lowStdLoaded.modelSlug).toBe("google-gemini-3.8-flash--low--standard");

    // All 6 distinct result files coexist cleanly.
    expect(loadAllCandidateResults("v1", rootDir).map((f) => f.modelSlug).sort()).toEqual([
      "anthropic-claude-haiku-5.5--low",
      "google-gemini-3.8-flash",
      "google-gemini-3.8-flash--low",
      "google-gemini-3.8-flash--low--standard",
      "google-gemini-3.8-flash--none",
      "google-gemini-3.8-flash--standard",
    ]);
  });

  it("supports --apply-review when only gold.json and review.json exist (no labels.json)", async () => {
    const dir = makeTempDir();
    const rootDir = join(dir, "answerer-eval");
    const p = answererEvalPaths(rootDir);
    mkdirSync(p.runDir("v1"), { recursive: true });

    const c1 = makeCase({ id: "c1" });
    const c2 = makeCase({ id: "c2", question: "Split Q?" });

    const gold: GoldFile = {
      run: "v1",
      models: ["j1", "j2", "j3"],
      generatedAt: "2026-12-06T00:00:00.000Z",
      stats: { totalCases: 2, goldCases: 1, unanimous: 1, verified: 0, humanAdjudicated: 0, pendingReview: 1, incomplete: 0 },
      cases: [{ ...c1, expect: ["yes"], adjudication: "unanimous" }],
    };
    const review: ReviewFile = {
      run: "v1",
      models: ["j1", "j2", "j3"],
      generatedAt: "2026-12-06T00:00:00.000Z",
      instructions: "",
      entries: [{ ...c2, judges: {}, expect: ["no"] }],
    };

    writeFileSync(p.gold("v1"), JSON.stringify(gold, null, 2));
    writeFileSync(p.review("v1"), JSON.stringify(review, null, 2));

    const out = await runAnswererLabel(
      { command: "label", run: "v1", models: ["j1", "j2", "j3"], budget: 1, concurrency: 1, applyReview: true },
      { createBenchChat: failingCreateBenchChat(), rootDir, log: () => {} },
    );
    expect(out.stats.goldCases).toBe(2);
    expect(out.stats.humanAdjudicated).toBe(1);
    expect(out.stats.pendingReview).toBe(0);

    const updated = JSON.parse(readFileSync(p.gold("v1"), "utf8")) as GoldFile;
    expect(updated.cases.map((c) => c.id)).toEqual(["c1", "c2"]);
  });
});
