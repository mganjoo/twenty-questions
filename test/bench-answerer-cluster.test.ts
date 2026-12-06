import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AI_BUCKETS,
  ALL_BUCKETS,
  ANSWERER_EVAL_ROOT,
  type AiBucket,
  type AnswererClusterArgs,
  type AnswererEvalCase,
  type ClustersFile,
  DEFAULT_CLUSTER_MODEL,
  PartitionValidationError,
  type SemanticCluster,
  answererEvalPaths,
  buildSemanticClusters,
  classifyClusterBatch,
  clusterTargetQuestions,
  clusterUserPrompt,
  computeBucketQuotas,
  computeDisagreement,
  extractTargetQuestionSets,
  loadCases,
  loadEvalSnapshotCandidates,
  loadHumanExportCandidates,
  normalizeQuestionText,
  parseAndValidatePartition,
  parseAnswererArgs,
  runAnswererCluster,
  sampleStratifiedCases,
} from "../src/bench/answerer";
import { createBenchChat } from "../src/bench/cli";
import type { ChatClient, ChatRequest, ChatResponse } from "../src/engine/chat";
import type { JevClient, JevQuestion, JevResult } from "../src/engine/jev";
import type { Answer } from "../src/engine/rules";
import { type Category, type GameEvent, type GameResult, emptyUsage } from "../src/engine/types";

const tempDirs: string[] = [];
function makeTempDir(prefix = "tq-ans-cluster-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeQuestionEvent(turn: number, question: string, answer: Answer, reason = "Secret answerer reasoning [L12]"): GameEvent {
  return {
    type: "question",
    turn,
    question,
    answer,
    reason,
    rejectedReplies: ["bad draft"],
    commands: [{ command: "grep -n foo /article.md", output: "12:foo" }],
    cited: [12],
    citedUnseen: [],
  };
}

function makeGame(opts: {
  id: string;
  targetId: string;
  title: string;
  category: Category;
  events: GameEvent[];
  outcome?: GameResult["outcome"];
  guesser?: string;
  answerer?: string;
}): GameResult {
  return {
    id: opts.id,
    target: { id: opts.targetId, title: opts.title, category: opts.category },
    guesser: opts.guesser ?? "openai/gpt-6.2-sol",
    answerer: opts.answerer ?? "anthropic/claude-haiku-5.5",
    revealCategory: true,
    outcome: opts.outcome ?? "won",
    turnsUsed: opts.events.length,
    events: opts.events,
    usage: { guesser: emptyUsage(), answerer: emptyUsage(), judge: emptyUsage() },
    durationMs: 1000,
    startedAt: "2026-12-06T00:00:00.000Z",
  };
}

function makeFakeChat(
  responder: (req: ChatRequest, callIndex: number) => string,
  costPerCall = 0.01,
): { client: ChatClient; requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  const client: ChatClient = {
    async chat(req: ChatRequest): Promise<ChatResponse> {
      const idx = requests.length;
      requests.push(req);
      const content = responder(req, idx);
      return {
        message: { role: "assistant", content },
        finishReason: "stop",
        usage: { ...emptyUsage(), calls: 1, promptTokens: 100, completionTokens: 40, cost: costPerCall },
      };
    },
  };
  return { client, requests };
}

function makeFakeJev(
  picker: (item: Record<string, unknown>, index: number) => { bucket: AiBucket; confidence?: number },
  costPerCall = 0.005,
): { client: JevClient; calls: Array<{ state: unknown; questions: Record<string, JevQuestion> }> } {
  const calls: Array<{ state: unknown; questions: Record<string, JevQuestion> }> = [];
  const client: JevClient = {
    async decide(state: unknown, questions: Record<string, JevQuestion>): Promise<JevResult> {
      calls.push({ state, questions });
      const items = ((state as { items?: Record<string, unknown>[] })?.items ?? []) as Record<string, unknown>[];
      const answers: JevResult["answers"] = {};
      for (let i = 0; i < items.length; i++) {
        const picked = picker(items[i]!, i);
        answers[`item${i}`] = {
          type: "choice",
          choice: picked.bucket,
          confidence: picked.confidence ?? 0.9,
          probabilities: { [picked.bucket]: picked.confidence ?? 0.9 },
        };
      }
      return {
        answers,
        usage: { ...emptyUsage(), calls: 1, promptTokens: 200, completionTokens: 20, cost: costPerCall },
      };
    },
  };
  return { client, calls };
}

describe("parseAnswererArgs", () => {
  it("parses required and optional flags with defaults and strips leading --", () => {
    const parsed = parseAnswererArgs(["--", "cluster", "--run", "v1", "--sources", "full-1, full-1-hydrogen"]);
    expect(parsed).toEqual({
      command: "cluster",
      run: "v1",
      sources: ["full-1", "full-1-hydrogen"],
      count: 250,
      budget: 5,
      clusterModel: DEFAULT_CLUSTER_MODEL,
      humanExport: undefined,
      concurrency: 6,
      route: undefined,
      seed: 20,
    });

    const custom = parseAnswererArgs([
      "cluster",
      "--run",
      "v2",
      "--sources",
      "full-1",
      "--count",
      "120",
      "--budget",
      "1.5",
      "--cluster-model",
      "google/gemini-4-hydrogen",
      "--human-export",
      "/tmp/human.json",
      "--concurrency",
      "3",
      "--route",
      "google=google",
      "--seed",
      "42",
    ]);
    expect(custom).toEqual({
      command: "cluster",
      run: "v2",
      sources: ["full-1"],
      count: 120,
      budget: 1.5,
      clusterModel: "google/gemini-4-hydrogen",
      humanExport: "/tmp/human.json",
      concurrency: 3,
      route: "google=google",
      seed: 42,
    });
  });

  it("rejects missing required flags, path traversal in --run, and invalid numbers", () => {
    expect(() => parseAnswererArgs([])).toThrow(/missing answerer subcommand/);
    expect(() => parseAnswererArgs(["unknown", "--run", "v1", "--sources", "s1"])).toThrow(/unknown answerer subcommand/);
    expect(() => parseAnswererArgs(["cluster", "--sources", "s1"])).toThrow(/--run is required/);
    expect(() => parseAnswererArgs(["cluster", "--run", "../escape", "--sources", "s1"])).toThrow(/invalid --run name/);
    expect(() => parseAnswererArgs(["cluster", "--run", "v1"])).toThrow(/--sources is required/);
    expect(() => parseAnswererArgs(["cluster", "--run", "v1", "--sources", "s1", "--budget", "0"])).toThrow(/--budget must be a positive number/);
    expect(() => parseAnswererArgs(["cluster", "--run", "v1", "--sources", "s1", "--count=-5"])).toThrow(/--count must be a positive integer/);
    expect(() => parseAnswererArgs(["cluster", "--run", "v1", "--sources", "s1", "--count", "0"])).toThrow(/--count must be a positive integer/);
    expect(() => parseAnswererArgs(["cluster", "--run", "v1", "--sources", "s1", "--concurrency", "1.5"])).toThrow(/--concurrency must be a positive integer/);
  });
});

describe("normalization, extraction, and prod-parity history", () => {
  it("normalizes whitespace, case, smart quotes, and trailing punctuation", () => {
    expect(normalizeQuestionText("  Is it a children’s   book?? ")).toBe("is it a children's book");
    expect(normalizeQuestionText("Is it a children's book!")).toBe("is it a children's book");
  });

  it("skips error games, merges exact duplicates across runs, and strips private reasoning from history", () => {
    const g1 = makeGame({
      id: "g1",
      targetId: "tiger",
      title: "Tiger",
      category: "animal",
      events: [
        makeQuestionEvent(1, "Is it a mammal?", "yes", "Line 1 says mammal [L1]"),
        makeQuestionEvent(2, "Does it live in Africa?", "no", "Line 5 says Asia [L5]"),
        { type: "guess", turn: 3, guess: "Lion", correct: false, method: "jev" },
        makeQuestionEvent(4, "Is it striped?", "yes", "Line 3 says stripes [L3]"),
      ],
    });
    const g2 = makeGame({
      id: "g2",
      targetId: "tiger",
      title: "Tiger",
      category: "animal",
      events: [
        makeQuestionEvent(1, "  is it a mammal?! ", "yes", "Different reason"),
        makeQuestionEvent(2, "Does it live in Africa?", "not_sure", "Unsure reason"),
      ],
    });
    const gErr = makeGame({
      id: "g-err",
      targetId: "tiger",
      title: "Tiger",
      category: "animal",
      outcome: "error",
      events: [makeQuestionEvent(1, "Error game question?", "no")],
    });

    const extracted = extractTargetQuestionSets(
      [
        { run: "run-a", games: [g1, gErr] },
        { run: "run-b", games: [g2] },
      ],
      { readArticleSummary: (id) => `Summary for ${id}` },
    );

    expect(extracted.stats).toEqual({
      gamesRead: 3,
      errorGamesSkipped: 1,
      turnsExtracted: 5,
      normalizedQuestions: 3,
    });
    expect(extracted.targets).toHaveLength(1);
    const tiger = extracted.targets[0]!;
    expect(tiger.summary).toBe("Summary for tiger");
    expect(tiger.groups.map((g) => g.normalized)).toEqual([
      "does it live in africa",
      "is it a mammal",
      "is it striped",
    ]);

    const africa = tiger.groups[0]!;
    expect(africa.answerCounts).toEqual({ yes: 0, no: 1, not_sure: 1, invalid_question: 0 });
    expect(africa.turns).toHaveLength(2);

    const stripedTurn = tiger.groups[2]!.turns[0]!;
    expect(stripedTurn.history).toEqual([
      { q: "Is it a mammal?", a: "yes" },
      { q: "Does it live in Africa?", a: "no" },
    ]);
    // Verify strictly `{ q, a }` keys only — no private answerer reasoning or citations leaked.
    for (const h of stripedTurn.history) {
      expect(Object.keys(h).sort()).toEqual(["a", "q"]);
    }
  });
});

describe("semantic clustering, partition validation, and disagreement signals", () => {
  it("validates partition completeness and rejects missing, duplicate, or out-of-range IDs", () => {
    expect(parseAndValidatePartition('{"clusters": [[3, 1], [2]]}', 3)).toEqual({
      ok: true,
      clusters: [[1, 3], [2]],
    });
    expect(parseAndValidatePartition("```json\n[[2], [1, 3]]\n```", 3)).toEqual({
      ok: true,
      clusters: [[1, 3], [2]],
    });

    const missing = parseAndValidatePartition('{"clusters": [[1], [3]]}', 3);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toMatch(/missing IDs: \[2\]/);

    const dup = parseAndValidatePartition('{"clusters": [[1, 2], [2, 3]]}', 3);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error).toMatch(/duplicate IDs: \[2\]/);

    const oor = parseAndValidatePartition('{"clusters": [[1, 2], [4]]}', 3);
    expect(oor.ok).toBe(false);
    if (!oor.ok) expect(oor.error).toMatch(/out-of-range/);

    const badJson = parseAndValidatePartition("not json at all", 2);
    expect(badJson.ok).toBe(false);
  });

  it("omits prior answers from clustering prompts, retries invalid groupings, and fails cleanly after maxAttempts", async () => {
    const g = makeGame({
      id: "g1",
      targetId: "paris",
      title: "Paris",
      category: "place",
      events: [
        makeQuestionEvent(1, "Is it in Europe?", "yes"),
        makeQuestionEvent(2, "Is it located in Europe?", "no"),
        makeQuestionEvent(3, "Is it a capital city?", "yes"),
      ],
    });
    const ts = extractTargetQuestionSets([{ run: "r1", games: [g] }]).targets[0]!;

    // Prompt must NOT leak old answers (`yes`, `no`, `not_sure`, `invalid_question`).
    const prompt = clusterUserPrompt(ts.target, ts.groups);
    expect(prompt).toContain("1. Is it a capital city?");
    expect(prompt).toContain("2. Is it in Europe?");
    expect(prompt).toContain("3. Is it located in Europe?");
    expect(prompt).not.toMatch(/\b(yes|no|not_sure|invalid_question)\b/i);

    // First attempt misses ID 3; second attempt fixes it.
    const { client, requests } = makeFakeChat((_req, idx) =>
      idx === 0 ? '{"clusters": [[1], [2]]}' : '{"clusters": [[1], [2, 3]]}',
    );
    const partition = await clusterTargetQuestions({
      client,
      model: DEFAULT_CLUSTER_MODEL,
      target: ts.target,
      groups: ts.groups,
      maxAttempts: 3,
    });
    expect(partition).toEqual([[1], [2, 3]]);
    expect(requests).toHaveLength(2);
    // Retry prompt includes the exact validation error.
    expect(requests[1]!.messages.at(-1)!.content).toMatch(/missing IDs: \[3\]/);

    // Always-invalid client throws PartitionValidationError cleanly.
    const alwaysBad = makeFakeChat(() => '{"clusters": [[1, 1]]}');
    await expect(
      clusterTargetQuestions({
        client: alwaysBad.client,
        model: DEFAULT_CLUSTER_MODEL,
        target: ts.target,
        groups: ts.groups,
        maxAttempts: 2,
      }),
    ).rejects.toBeInstanceOf(PartitionValidationError);
  });

  it("computes hard vs soft vs none disagreement, notSureRate, and avgTurn", () => {
    expect(computeDisagreement({ yes: 2, no: 1, not_sure: 0, invalid_question: 0 })).toBe("hard");
    expect(computeDisagreement({ yes: 2, no: 0, not_sure: 1, invalid_question: 0 })).toBe("soft");
    expect(computeDisagreement({ yes: 0, no: 1, not_sure: 0, invalid_question: 1 })).toBe("soft");
    expect(computeDisagreement({ yes: 3, no: 0, not_sure: 0, invalid_question: 0 })).toBe("none");

    const g1 = makeGame({
      id: "g1",
      targetId: "paris",
      title: "Paris",
      category: "place",
      events: [
        makeQuestionEvent(1, "Is it in Europe?", "yes"),
        makeQuestionEvent(5, "Is it a river city?", "not_sure"),
      ],
    });
    const g2 = makeGame({
      id: "g2",
      targetId: "paris",
      title: "Paris",
      category: "place",
      events: [
        makeQuestionEvent(3, "Is it located in Europe?", "no"),
        makeQuestionEvent(7, "Is it a river city?", "yes"),
      ],
    });

    const ts = extractTargetQuestionSets([
      { run: "r1", games: [g1] },
      { run: "r2", games: [g2] },
    ]).targets[0]!;
    // Groups sorted: 1 = "is it a river city", 2 = "is it in europe", 3 = "is it located in europe"
    const clusters = buildSemanticClusters(ts, [[1], [2, 3]]);
    expect(clusters).toHaveLength(2);

    const river = clusters[0]!;
    expect(river.disagreement).toBe("soft");
    expect(river.notSureRate).toBeCloseTo(0.5);
    expect(river.avgTurn).toBeCloseTo(6);
    expect(river.answerCounts).toEqual({ yes: 1, no: 0, not_sure: 1, invalid_question: 0 });

    const europe = clusters[1]!;
    expect(europe.disagreement).toBe("hard");
    expect(europe.notSureRate).toBe(0);
    expect(europe.avgTurn).toBeCloseTo(2);
    expect(europe.answerCounts).toEqual({ yes: 1, no: 1, not_sure: 0, invalid_question: 0 });
  });
});

describe("Jev batch classification", () => {
  it("sends { target, category, target_summary, question, avg_turn } and maps Jev choice answers", async () => {
    const { client, calls } = makeFakeJev((item) => {
      const q = String(item.question).toLowerCase();
      if (q.includes(" or ")) return { bucket: "compound_or", confidence: 0.95 };
      if (Number(item.avg_turn) >= 12) return { bucket: "context_followup", confidence: 0.88 };
      return { bucket: "nuance_trap", confidence: 0.82 };
    });

    const { results, usage } = await classifyClusterBatch(client, [
      {
        clusterId: "paris__c001",
        target: "Paris",
        category: "place",
        target_summary: "Paris is the capital of France.",
        question: "Is it in France or Germany?",
        avg_turn: 3.5,
      },
      {
        clusterId: "paris__c002",
        target: "Paris",
        category: "place",
        target_summary: "Paris is the capital of France.",
        question: "Was it founded by them?",
        avg_turn: 14,
      },
    ]);

    expect(calls).toHaveLength(1);
    const state = calls[0]!.state as { items: Array<Record<string, unknown>> };
    expect(state.items[0]).toEqual({
      target: "Paris",
      category: "place",
      target_summary: "Paris is the capital of France.",
      question: "Is it in France or Germany?",
      avg_turn: 3.5,
    });
    expect(calls[0]!.questions.item0!.type).toBe("choice");
    expect(results).toEqual([
      { clusterId: "paris__c001", bucket: "compound_or", confidence: 0.95 },
      { clusterId: "paris__c002", bucket: "context_followup", confidence: 0.88 },
    ]);
    expect(usage.cost).toBeCloseTo(0.005);
  });
});

describe("human_shorthand_invalid loader", () => {
  it("loads answerer-only cases from evals/snapshots.json, excluding 'correct' guess-win snapshots", () => {
    const candidates = loadEvalSnapshotCandidates();
    expect(candidates.length).toBeGreaterThanOrEqual(10);
    for (const c of candidates) {
      expect(c.evalCase.bucket).toBe("human_shorthand_invalid");
      expect(c.evalCase.articleSource).toBe("evals");
      expect(c.evalCase.expect).toBeDefined();
      expect(c.evalCase.expect).not.toContain("correct");
      for (const h of c.evalCase.history) {
        expect(Object.keys(h).sort()).toEqual(["a", "q"]);
      }
    }
    // Verify known snapshot cases are included and guess-win cases are excluded.
    const ids = candidates.map((c) => c.evalCase.source.gameId);
    expect(ids).toContain("hobbit-t01-bare-word");
    expect(ids).toContain("gibberish-input");
    expect(ids).not.toContain("hobbit-direct-win");
    expect(ids).not.toContain("alex-t13-shorthand-win");
  });

  it("loads D1 human export rows, skips AI games and missing articles, and strips history reasoning", () => {
    const dir = makeTempDir();
    const privArticles = join(dir, "private-articles");
    mkdirSync(privArticles, { recursive: true });
    writeFileSync(join(privArticles, "eiffel-tower.md"), "# Eiffel Tower\n\nLandmark in Paris.\n");

    const humanGame = makeGame({
      id: "h-game-1",
      targetId: "eiffel-tower",
      title: "Eiffel Tower",
      category: "place",
      guesser: "human",
      events: [
        makeQuestionEvent(1, "Europe", "yes", "Private reason 1"),
        makeQuestionEvent(2, "what height is it", "invalid_question", "Private reason 2"),
      ],
    });
    const aiGame = makeGame({
      id: "ai-game-1",
      targetId: "eiffel-tower",
      title: "Eiffel Tower",
      category: "place",
      guesser: "openai/gpt-6.2-sol",
      events: [makeQuestionEvent(1, "Is it tall?", "yes")],
    });
    const missingArtGame = makeGame({
      id: "h-game-missing",
      targetId: "nonexistent-place",
      title: "Nonexistent Place",
      category: "place",
      guesser: "human",
      events: [makeQuestionEvent(1, "Big?", "yes")],
    });

    const exportFile = join(dir, "d1-export.json");
    writeFileSync(
      exportFile,
      JSON.stringify([
        {
          results: [
            { id: humanGame.id, result_json: JSON.stringify(humanGame) },
            { id: aiGame.id, result_json: JSON.stringify(aiGame) },
            { id: missingArtGame.id, result_json: JSON.stringify(missingArtGame) },
          ],
        },
      ]),
    );

    const loaded = loadHumanExportCandidates(exportFile, {
      privateArticlesDir: privArticles,
      evalsArticlesDir: join(dir, "empty-evals"),
    });

    expect(loaded.gamesRead).toBe(3);
    expect(loaded.skippedMissingArticle).toBe(1);
    expect(loaded.candidates).toHaveLength(2);
    const invalidCase = loaded.candidates.find((c) => c.evalCase.question === "what height is it")!;
    expect(invalidCase.evalCase.article).toBe("eiffel-tower.md");
    expect(invalidCase.evalCase.articleSource).toBe("private");
    expect(invalidCase.evalCase.history).toEqual([{ q: "Europe", a: "yes" }]);
    expect(invalidCase.priority).toBeGreaterThan(
      loaded.candidates.find((c) => c.evalCase.question === "Europe")!.priority,
    );
  });
});

describe("stratified sampling", () => {
  it("computes balanced quotas and redistributes shortfall proportionally", () => {
    const plenty = computeBucketQuotas(250, {
      simple_factual: 100,
      nuance_trap: 100,
      absence_negative: 100,
      compound_or: 100,
      context_followup: 100,
      human_shorthand_invalid: 100,
    });
    expect(Object.values(plenty).reduce((a, b) => a + b, 0)).toBe(250);
    expect(plenty.nuance_trap).toBeGreaterThanOrEqual(62);
    expect(plenty.nuance_trap).toBeLessThanOrEqual(63);
    for (const b of ["simple_factual", "absence_negative", "compound_or", "context_followup", "human_shorthand_invalid"] as const) {
      expect(plenty[b]).toBeGreaterThanOrEqual(37);
      expect(plenty[b]).toBeLessThanOrEqual(38);
    }

    // When human bucket only has 10 items, the shortfall redistributes across AI buckets to still hit 100.
    const capped = computeBucketQuotas(100, {
      simple_factual: 50,
      nuance_trap: 50,
      absence_negative: 50,
      compound_or: 50,
      context_followup: 50,
      human_shorthand_invalid: 10,
    });
    expect(capped.human_shorthand_invalid).toBe(10);
    expect(Object.values(capped).reduce((a, b) => a + b, 0)).toBe(100);
    expect(capped.nuance_trap).toBeGreaterThan(capped.simple_factual);
  });

  it("oversamples hard disagreement -> soft/not_sure -> late turns, balances targets, and keeps 1 entry per cluster", () => {
    const makeCluster = (
      idx: number,
      targetId: string,
      category: Category,
      bucket: AiBucket,
      disagreement: "none" | "soft" | "hard",
      notSureRate: number,
      avgTurn: number,
      withHistory = true,
    ): SemanticCluster => ({
      clusterId: `${targetId}__c${String(idx).padStart(3, "0")}`,
      target: { id: targetId, title: targetId, category },
      article: `${targetId}.md`,
      articleSource: "private",
      canonical: `Question ${idx} for ${targetId}?`,
      questionIds: [idx],
      memberQuestions: [`Question ${idx} for ${targetId}?`],
      memberCount: 2,
      answerCounts: { yes: 1, no: disagreement === "hard" ? 1 : 0, not_sure: notSureRate > 0 ? 1 : 0, invalid_question: 0 },
      disagreement,
      notSureRate,
      avgTurn,
      bucket,
      bucketConfidence: 0.9,
      turns: [
        {
          run: "r1",
          gameId: `g-${idx}`,
          turn: Math.round(avgTurn),
          question: `Question ${idx} for ${targetId}?`,
          answer: "yes",
          history: withHistory ? [{ q: "Prior Q?", a: "yes" }] : [],
          target: { id: targetId, title: targetId, category },
          article: `${targetId}.md`,
          articleSource: "private",
        },
      ],
    });

    const aiClusters: SemanticCluster[] = [
      // Target A has 6 hard disagreements in nuance_trap; Targets B, C, D have mix of hard/soft/late/early.
      makeCluster(1, "target-a", "person", "nuance_trap", "hard", 0, 5),
      makeCluster(2, "target-a", "person", "nuance_trap", "hard", 0, 6),
      makeCluster(3, "target-a", "person", "nuance_trap", "hard", 0, 7),
      makeCluster(4, "target-a", "person", "nuance_trap", "hard", 0, 8),
      makeCluster(5, "target-a", "person", "nuance_trap", "hard", 0, 9),
      makeCluster(6, "target-a", "person", "nuance_trap", "hard", 0, 10),
      makeCluster(7, "target-b", "place", "nuance_trap", "hard", 0, 4),
      makeCluster(8, "target-c", "animal", "nuance_trap", "soft", 0.5, 6),
      makeCluster(9, "target-d", "food", "nuance_trap", "none", 0, 15),
      makeCluster(10, "target-d", "food", "nuance_trap", "none", 0, 2),
      // Other buckets for balance
      makeCluster(11, "target-b", "place", "simple_factual", "none", 0, 12),
      makeCluster(12, "target-c", "animal", "simple_factual", "none", 0, 2),
      makeCluster(13, "target-d", "food", "absence_negative", "soft", 0.5, 9),
      makeCluster(14, "target-b", "place", "compound_or", "none", 0, 8),
      makeCluster(15, "target-c", "animal", "context_followup", "none", 0, 14, true),
    ];

    // Add a turn without history to cluster 15 as well to verify context_followup picks the turn with history.
    aiClusters.find((c) => c.clusterId === "target-c__c015")!.turns.unshift({
      run: "r0",
      gameId: "g-no-hist",
      turn: 14,
      question: "Question 15 for target-c?",
      answer: "yes",
      history: [],
      target: { id: "target-c", title: "target-c", category: "animal" },
      article: "target-c.md",
      articleSource: "private",
    });

    const res1 = sampleStratifiedCases({ aiClusters, humanCandidates: [], count: 8, seed: 20 });
    const res2 = sampleStratifiedCases({ aiClusters, humanCandidates: [], count: 8, seed: 20 });
    // Deterministic across runs.
    expect(res1.cases).toEqual(res2.cases);
    expect(res1.cases).toHaveLength(8);
    // Strictly 1 entry per cluster.
    expect(new Set(res1.cases.map((c) => c.id)).size).toBe(8);

    // Target A must not monopolize all nuance_trap picks even though it has 6 hard disagreements.
    const targetACount = res1.cases.filter((c) => c.target.id === "target-a").length;
    expect(targetACount).toBeLessThanOrEqual(3);
    // Target B's hard disagreement in nuance_trap must be included.
    expect(res1.cases.some((c) => c.id === "target-b__c007")).toBe(true);
    // In simple_factual, late turn (avgTurn=12) beats early turn (avgTurn=2).
    const simplePicked = res1.cases.filter((c) => c.bucket === "simple_factual");
    expect(simplePicked[0]!.id).toBe("target-b__c011");
    // In context_followup, representative turn has non-empty history.
    const ctxPicked = res1.cases.find((c) => c.bucket === "context_followup")!;
    expect(ctxPicked.history.length).toBeGreaterThan(0);
  });
});

describe("end-to-end runAnswererCluster: pipeline, budget stop & resume, and privacy isolation", () => {
  function buildFixtureWorkspace() {
    const dir = makeTempDir();
    const resultsRoot = join(dir, "private/results/season-3");
    const privateArticlesDir = join(dir, "private/articles");
    const evalRoot = join(dir, "private/answerer-eval");
    mkdirSync(join(resultsRoot, "run-a"), { recursive: true });
    mkdirSync(join(resultsRoot, "run-b"), { recursive: true });
    mkdirSync(privateArticlesDir, { recursive: true });

    const targets: Array<{ id: string; title: string; category: Category; summary: string }> = [
      { id: "tiger", title: "Tiger", category: "animal", summary: "The tiger is the largest living cat species." },
      { id: "paris", title: "Paris", category: "place", summary: "Paris is the capital of France." },
      { id: "ada-lovelace", title: "Ada Lovelace", category: "person", summary: "Ada Lovelace was an English mathematician." },
    ];

    for (const t of targets) {
      writeFileSync(join(privateArticlesDir, `${t.id}.md`), `# ${t.title}\n\n${t.summary}\n`);
    }

    // Run A (Haiku answerer) + Run B (Hydrogen answerer) with paraphrases & disagreements.
    const gamesA: GameResult[] = [
      makeGame({
        id: "g-tiger-a",
        targetId: "tiger",
        title: "Tiger",
        category: "animal",
        events: [
          makeQuestionEvent(1, "Is it a mammal?", "yes", "Private A1"),
          makeQuestionEvent(4, "Is it native to Africa or Asia?", "yes", "Private A2"),
          makeQuestionEvent(9, "Is it nicknamed the king of the jungle?", "no", "Private A3"),
        ],
      }),
      makeGame({
        id: "g-paris-a",
        targetId: "paris",
        title: "Paris",
        category: "place",
        events: [
          makeQuestionEvent(1, "Is it in Europe?", "yes", "Private P1"),
          makeQuestionEvent(6, "Does it have a coastline?", "no", "Private P2"),
          makeQuestionEvent(11, "Was it mentioned earlier as a capital?", "yes", "Private P3"),
        ],
      }),
      makeGame({
        id: "g-ada-a",
        targetId: "ada-lovelace",
        title: "Ada Lovelace",
        category: "person",
        events: [
          makeQuestionEvent(2, "Was she born before 1850?", "yes", "Private Ada1"),
          makeQuestionEvent(8, "Did she win a Nobel Prize?", "no", "Private Ada2"),
        ],
      }),
      // Error game must be ignored.
      makeGame({
        id: "g-err",
        targetId: "tiger",
        title: "Tiger",
        category: "animal",
        outcome: "error",
        events: [makeQuestionEvent(1, "Should be skipped?", "no")],
      }),
    ];

    const gamesB: GameResult[] = [
      makeGame({
        id: "g-tiger-b",
        targetId: "tiger",
        title: "Tiger",
        category: "animal",
        answerer: "google/gemini-4-hydrogen",
        events: [
          makeQuestionEvent(1, "Is this animal a mammal?", "yes", "Private B1"),
          makeQuestionEvent(5, "Is it called the king of the jungle?", "yes", "Private B2 — hard disagreement!"),
        ],
      }),
      makeGame({
        id: "g-paris-b",
        targetId: "paris",
        title: "Paris",
        category: "place",
        answerer: "google/gemini-4-hydrogen",
        events: [
          makeQuestionEvent(2, "Is it located in Europe?", "yes", "Private PB1"),
          makeQuestionEvent(7, "Does it have a coastline?", "not_sure", "Private PB2 — soft disagreement!"),
        ],
      }),
      makeGame({
        id: "g-ada-b",
        targetId: "ada-lovelace",
        title: "Ada Lovelace",
        category: "person",
        answerer: "google/gemini-4-hydrogen",
        events: [
          makeQuestionEvent(3, "Was she born prior to 1850?", "yes", "Private AdaB1"),
          makeQuestionEvent(9, "Did she win a Nobel Prize?", "not_sure", "Private AdaB2"),
        ],
      }),
    ];

    for (const g of gamesA) writeFileSync(join(resultsRoot, "run-a", `${g.id}.json`), JSON.stringify(g));
    for (const g of gamesB) writeFileSync(join(resultsRoot, "run-b", `${g.id}.json`), JSON.stringify(g));

    return { dir, resultsRoot, privateArticlesDir, evalRoot };
  }

  function makeSmartClusterChat(costPerCall: number) {
    return makeFakeChat((req) => {
      const userText = req.messages.find((m) => m.role === "user")!.content as string;
      // Parse numbered lines "1. ..."
      const lines = userText.split("\n").filter((l) => /^\d+\.\s+/.test(l));
      const ids = lines.map((_, i) => i + 1);
      // Merge exact test paraphrases:
      // - tiger: "is it a mammal" + "is this animal a mammal"; "king of the jungle" pair
      // - paris: "is it in europe" + "is it located in europe"
      // - ada: "born before 1850" + "born prior to 1850"
      const clusters: number[][] = [];
      const used = new Set<number>();
      const tryPair = (re: RegExp) => {
        const matched = lines
          .map((l, idx) => ({ id: idx + 1, l }))
          .filter(({ id, l }) => !used.has(id) && re.test(l))
          .map(({ id }) => id);
        if (matched.length > 0) {
          clusters.push(matched);
          for (const id of matched) used.add(id);
        }
      };
      tryPair(/mammal/i);
      tryPair(/king of the jungle/i);
      tryPair(/europe/i);
      tryPair(/1850/i);
      for (const id of ids) {
        if (!used.has(id)) clusters.push([id]);
      }
      return JSON.stringify({ clusters });
    }, costPerCall);
  }

  function makeSmartBucketJev(costPerCall: number) {
    return makeFakeJev((item) => {
      const q = String(item.question).toLowerCase();
      if (q.includes(" or ")) return { bucket: "compound_or", confidence: 0.93 };
      if (q.includes("earlier")) return { bucket: "context_followup", confidence: 0.91 };
      if (q.includes("nobel") || q.includes("coastline")) return { bucket: "absence_negative", confidence: 0.87 };
      if (q.includes("nickname") || q.includes("king of the jungle") || q.includes("1850")) {
        return { bucket: "nuance_trap", confidence: 0.9 };
      }
      return { bucket: "simple_factual", confidence: 0.95 };
    }, costPerCall);
  }

  it("runs full clustering + Jev classification + sampling and emits valid clusters.json and cases.json", async () => {
    const fx = buildFixtureWorkspace();
    const chat = makeSmartClusterChat(0.01);
    const jev = makeSmartBucketJev(0.005);

    const args = parseAnswererArgs([
      "cluster",
      "--run",
      "eval-v1",
      "--sources",
      "run-a,run-b",
      "--count",
      "12",
      "--budget",
      "2",
      "--concurrency",
      "2",
    ]) as AnswererClusterArgs;

    const outcome = await runAnswererCluster(args, {
      createBenchChat,
      chat: chat.client,
      jev: jev.client,
      rootDir: fx.evalRoot,
      resultsRoot: fx.resultsRoot,
      privateArticlesDir: fx.privateArticlesDir,
      jevBatchSize: 4,
      log: () => {},
    });

    expect(outcome.stoppedForBudget).toBe(false);
    expect(outcome.targetsTotal).toBe(3);
    expect(outcome.targetsClustered).toBe(3);
    // 3 targets -> 1 LLM call per target.
    expect(chat.requests).toHaveLength(3);
    // 8 semantic clusters across 3 targets -> 2 Jev batches of 4.
    expect(outcome.clustersTotal).toBe(8);
    expect(outcome.clustersClassified).toBe(8);
    expect(jev.calls).toHaveLength(2);
    expect(outcome.casesCount).toBe(12);

    const clustersFile = JSON.parse(readFileSync(outcome.clustersPath, "utf8")) as ClustersFile;
    expect(clustersFile.stats.errorGamesSkipped).toBe(1);
    expect(clustersFile.stats.hardDisagreementClusters).toBe(1);
    expect(clustersFile.stats.softDisagreementClusters).toBe(2);
    expect(clustersFile.clusters).toHaveLength(8);
    expect(clustersFile.cost.total).toBeCloseTo(3 * 0.01 + 2 * 0.005);

    const cases = loadCases("eval-v1", fx.evalRoot);
    expect(cases).toHaveLength(12);
    // Strictly 1 entry per cluster/case ID.
    expect(new Set(cases.map((c) => c.id)).size).toBe(12);
    // All 6 buckets represented.
    for (const b of ALL_BUCKETS) {
      expect(cases.some((c) => c.bucket === b)).toBe(true);
    }
    // Verify flat schema and prod-parity history on every case.
    for (const c of cases) {
      expect(c.target.id).toBeTruthy();
      expect(c.target.title).toBeTruthy();
      expect(c.article).toMatch(/\.md$/);
      expect(["private", "evals"]).toContain(c.articleSource);
      expect(c.question.length).toBeGreaterThan(0);
      expect(["none", "soft", "hard"]).toContain(c.source.disagreement);
      for (const h of c.history) {
        expect(Object.keys(h).sort()).toEqual(["a", "q"]);
      }
    }
    // The hard-disagreement tiger cluster must be included in cases.json.
    expect(cases.some((c) => c.target.id === "tiger" && c.source.disagreement === "hard")).toBe(true);
  });

  it("stops cleanly on --budget during clustering and classification and resumes with zero duplicate calls", async () => {
    const fx = buildFixtureWorkspace();
    const chat1 = makeSmartClusterChat(0.05);
    const jev1 = makeSmartBucketJev(0.03);

    const baseArgs = [
      "cluster",
      "--run",
      "resume-test",
      "--sources",
      "run-a,run-b",
      "--count",
      "10",
      "--concurrency",
      "1",
    ];

    // Pass 1: budget $0.08 allows 2 cluster calls ($0.10 >= $0.08 after 2nd, so 3rd call hits budget check).
    const pass1 = await runAnswererCluster(parseAnswererArgs([...baseArgs, "--budget", "0.08"]) as AnswererClusterArgs, {
      createBenchChat,
      chat: chat1.client,
      jev: jev1.client,
      rootDir: fx.evalRoot,
      resultsRoot: fx.resultsRoot,
      privateArticlesDir: fx.privateArticlesDir,
      jevBatchSize: 4,
      log: () => {},
    });
    expect(pass1.stoppedForBudget).toBe(true);
    expect(pass1.stoppedPhase).toBe("cluster");
    expect(pass1.targetsClustered).toBe(2);
    expect(chat1.requests).toHaveLength(2);
    expect(jev1.calls).toHaveLength(0);
    expect(existsSync(pass1.statePath)).toBe(true);
    expect(existsSync(pass1.casesPath)).toBe(false);

    // Pass 2: budget $0.07 finishes the 3rd target ($0.05) + 1st Jev batch ($0.03 -> total $0.08 >= $0.07), stops before 2nd Jev batch.
    const chat2 = makeSmartClusterChat(0.05);
    const jev2 = makeSmartBucketJev(0.03);
    const pass2 = await runAnswererCluster(parseAnswererArgs([...baseArgs, "--budget", "0.07"]) as AnswererClusterArgs, {
      createBenchChat,
      chat: chat2.client,
      jev: jev2.client,
      rootDir: fx.evalRoot,
      resultsRoot: fx.resultsRoot,
      privateArticlesDir: fx.privateArticlesDir,
      jevBatchSize: 4,
      log: () => {},
    });
    expect(pass2.stoppedForBudget).toBe(true);
    expect(pass2.stoppedPhase).toBe("classify");
    // Only the 1 remaining target was clustered!
    expect(chat2.requests).toHaveLength(1);
    expect(jev2.calls).toHaveLength(1);
    expect(pass2.clustersClassified).toBe(4);

    // Pass 3: budget $1 finishes the remaining 1 Jev batch with 0 cluster calls and writes final outputs.
    const chat3 = makeSmartClusterChat(0.05);
    const jev3 = makeSmartBucketJev(0.03);
    const pass3 = await runAnswererCluster(parseAnswererArgs([...baseArgs, "--budget", "1"]) as AnswererClusterArgs, {
      createBenchChat,
      chat: chat3.client,
      jev: jev3.client,
      rootDir: fx.evalRoot,
      resultsRoot: fx.resultsRoot,
      privateArticlesDir: fx.privateArticlesDir,
      jevBatchSize: 4,
      log: () => {},
    });
    expect(pass3.stoppedForBudget).toBe(false);
    expect(chat3.requests).toHaveLength(0);
    expect(jev3.calls).toHaveLength(1);
    expect(pass3.casesCount).toBe(10);
    expect(pass3.totalCost).toBeCloseTo(3 * 0.05 + 2 * 0.03);
    expect(existsSync(pass3.clustersPath)).toBe(true);
    expect(existsSync(pass3.casesPath)).toBe(true);
  });

  it("keeps all default outputs isolated under gitignored private/answerer-eval/", () => {
    const p = answererEvalPaths();
    const rel = relative(resolve(ANSWERER_EVAL_ROOT, "../.."), p.cases("season3-v1"));
    expect(rel).toBe(join("private", "answerer-eval", "season3-v1", "cases.json"));
    expect(p.clusters("season3-v1")).not.toContain("web/public/data");
    expect(p.cases("season3-v1")).not.toContain("web/public/data");
    expect(AI_BUCKETS).toHaveLength(5);
    expect(ALL_BUCKETS).toHaveLength(6);
  });

  it("wires --human-export end-to-end and fails fast when JEV_API_KEY is missing", async () => {
    const fx = buildFixtureWorkspace();
    const humanExportPath = join(fx.dir, "human-export.json");
    const humanGame = makeGame({
      id: "h-tiger-1",
      targetId: "tiger",
      title: "Tiger",
      category: "animal",
      guesser: "human",
      events: [
        makeQuestionEvent(1, "big cat", "yes", "Private human reason"),
        makeQuestionEvent(2, "how heavy is it", "invalid_question", "Private invalid reason"),
      ],
    });
    writeFileSync(humanExportPath, JSON.stringify([humanGame]));

    const chat = makeSmartClusterChat(0.01);
    const args = parseAnswererArgs([
      "cluster",
      "--run",
      "human-e2e",
      "--sources",
      "run-a",
      "--count",
      "25",
      "--budget",
      "2",
      "--human-export",
      humanExportPath,
    ]) as AnswererClusterArgs;

    // Missing JEV_API_KEY fails fast BEFORE spending on clustering.
    await expect(
      runAnswererCluster(args, {
        createBenchChat,
        chat: chat.client,
        env: {},
        rootDir: fx.evalRoot,
        resultsRoot: fx.resultsRoot,
        privateArticlesDir: fx.privateArticlesDir,
        log: () => {},
      }),
    ).rejects.toThrow(/JEV_API_KEY is not set/);
    expect(chat.requests).toHaveLength(0);

    // With Jev provided, human-export cases are merged into bucket 6 alongside evals/snapshots.json.
    const jev = makeSmartBucketJev(0.005);
    const outcome = await runAnswererCluster(args, {
      createBenchChat,
      chat: chat.client,
      jev: jev.client,
      rootDir: fx.evalRoot,
      resultsRoot: fx.resultsRoot,
      privateArticlesDir: fx.privateArticlesDir,
      log: () => {},
    });
    expect(outcome.stoppedForBudget).toBe(false);
    const cases = loadCases("human-e2e", fx.evalRoot);
    const humanCases = cases.filter((c) => c.bucket === "human_shorthand_invalid");
    expect(humanCases.some((c) => c.source.run === "evals-snapshots")).toBe(true);
    expect(humanCases.some((c) => c.source.run === "human-export" && c.question === "how heavy is it")).toBe(true);
  });
});
