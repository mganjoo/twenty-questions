import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BudgetTracker,
  DEFAULT_SORTER,
  SchrodingerAnswerer,
  type SearchState,
  matchesPoolTitle,
  parseSortReply,
  runSearch,
  samplePool,
  sortChunk,
} from "../src/bench/adversarial";
import type { ChatClient, ChatRequest, ChatResponse } from "../src/engine/chat";
import { MAX_TURNS } from "../src/engine/rules";
import { emptyUsage } from "../src/engine/types";
import { ScriptedClient, reply, toolCall } from "./helpers";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tq-adv-search-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("adversarial sorter and larger-side split", () => {
  it("parses varied Y/N line formats and retries skipped titles once", async () => {
    const parsed = parseSortReply("1. Y\n2: n\n3) y\n4 N\n1. N", ["A", "B", "C", "D"]);
    expect([...parsed.entries()]).toEqual([
      [0, true],
      [1, false],
      [2, true],
      [3, false],
    ]);

    const client = new ScriptedClient([
      // Attempt 1 skips #2 ("Beta") and #4 ("Delta")
      reply("1 Y\n3 N"),
      // Attempt 2 receives only Beta (1) and Delta (2), classifies Beta and skips Delta
      reply("1 N"),
    ]);

    const result = await sortChunk({
      client,
      model: DEFAULT_SORTER,
      category: "place",
      question: "Is it in Europe?",
      titles: ["Alpha", "Beta", "Gamma", "Delta"],
    });

    expect(client.requests).toHaveLength(2);
    expect(client.requests[1]!.messages[1]!.content).toContain("1. Beta\n2. Delta");
    expect([...result.entries()]).toEqual([
      ["Alpha", true],
      ["Gamma", false],
      ["Beta", false],
    ]);
    expect(result.has("Delta")).toBe(false);
  });

  it("picks the larger side (yes > no, no > yes, tie -> yes) and drops unparsed titles", async () => {
    const pool = ["Paris", "Lyon", "Tokyo", "Osaka", "Kyoto", "Unknown"];
    const client = new ScriptedClient([
      // Q1: 2 yes, 3 no, 1 dropped (after retry also omits it) -> NO, keeps 3
      reply("1 Y\n2 Y\n3 N\n4 N\n5 N"),
      reply("garbage"),
      // Q2 on [Tokyo, Osaka, Kyoto]: 2 yes, 1 no -> YES, keeps 2
      reply("1 Y\n2 Y\n3 N"),
      // Q3 on [Tokyo, Osaka]: 1 yes, 1 no (tie) -> YES, keeps 1
      reply("1 Y\n2 N"),
    ]);

    const adv = new SchrodingerAnswerer({
      category: "place",
      pool,
      sorterClient: client,
      sorterModel: DEFAULT_SORTER,
      resolveTitleFn: async (t) => t,
    });

    const a1 = await adv.answer("Is it in Europe?");
    expect(a1.answer).toBe("no");
    expect(adv.pool).toEqual(["Tokyo", "Osaka", "Kyoto"]);
    expect(adv.log[0]).toMatchObject({ turn: 1, kind: "question", answer: "no", yes: 2, no: 3, dropped: 1, poolAfter: 3 });

    const a2 = await adv.answer("Is it on Honshu?");
    expect(a2.answer).toBe("yes");
    expect(adv.pool).toEqual(["Tokyo", "Osaka"]);
    expect(adv.log[1]).toMatchObject({ turn: 2, answer: "yes", yes: 2, no: 1, dropped: 0, poolAfter: 2 });

    const a3 = await adv.answer("Is it the capital?");
    expect(a3.answer).toBe("yes");
    expect(adv.pool).toEqual(["Tokyo"]);
    expect(adv.log[2]).toMatchObject({ turn: 3, answer: "yes", yes: 1, no: 1, dropped: 0, poolAfter: 1 });
  });
});

describe("adversarial guess matching and one-left rule", () => {
  it("matches exact normalized names, redirects, and 6+ char titles inside a longer guess", () => {
    expect(matchesPoolTitle("the big sleep", "The Big Sleep")).toBe(true);
    expect(matchesPoolTitle("Pokemon", "Pokémon")).toBe(true);
    expect(matchesPoolTitle("Harry Potter", "Harry Potter (character)")).toBe(true);
    expect(matchesPoolTitle("JFK", "John F. Kennedy", "John F. Kennedy")).toBe(true);

    // Title-inside-guess for 6+ normalized chars
    expect(matchesPoolTitle("The Big Sleep by Raymond Chandler", "The Big Sleep")).toBe(true);
    expect(matchesPoolTitle("Is it Albert Einstein?", "Albert Einstein")).toBe(true);

    // Titles under 6 normalized chars must NOT substring-match inside unrelated words
    expect(matchesPoolTitle("Elephant", "Ant")).toBe(false);
    expect(matchesPoolTitle("Tiger shark", "Tiger")).toBe(false);
    // Exact match still works for short titles
    expect(matchesPoolTitle("Tiger", "Tiger")).toBe(true);

    // Empty / punctuation-only guess never matches
    expect(matchesPoolTitle("???", "The Big Sleep")).toBe(false);
  });

  it("removes matched members on wrong guesses and returns correct only when nothing else is left", async () => {
    const noopSorter = new ScriptedClient([]);
    const adv = new SchrodingerAnswerer({
      category: "creative work",
      pool: ["The Big Sleep", "Casablanca", "Tiger"],
      sorterClient: noopSorter,
      sorterModel: DEFAULT_SORTER,
      resolveTitleFn: async (g) => (g === "Bogart Classic" ? "Casablanca" : g),
    });

    // Guess matches "The Big Sleep" via title-inside-guess, but 2 others remain -> wrong, removed
    const v1 = await adv.judge("The Big Sleep by Raymond Chandler");
    expect(v1.correct).toBe(false);
    expect(adv.pool).toEqual(["Casablanca", "Tiger"]);

    // Guess matches "Casablanca" via redirect resolution, 1 other remains -> wrong, removed
    const v2 = await adv.judge("Bogart Classic");
    expect(v2.correct).toBe(false);
    expect(adv.pool).toEqual(["Tiger"]);

    // Wrong guess when 1 remains -> still wrong, pool unchanged
    const v3 = await adv.judge("Tiger shark");
    expect(v3.correct).toBe(false);
    expect(adv.pool).toEqual(["Tiger"]);

    // Exact guess of the sole remaining member -> correct!
    const v4 = await adv.judge("Tiger");
    expect(v4.correct).toBe(true);
    expect(adv.pool).toEqual(["Tiger"]);

    // Empty pool never wins
    const emptyAdv = new SchrodingerAnswerer({
      category: "animal",
      pool: [],
      sorterClient: noopSorter,
      sorterModel: DEFAULT_SORTER,
      resolveTitleFn: async (g) => g,
    });
    expect((await emptyAdv.judge("Tiger")).correct).toBe(false);
  });
});

describe("adversarial search budget stop and resume", () => {
  it("pauses on budget mid-search and resumes cleanly without duplicating turns", async () => {
    const rootDir = makeTempDir();
    const guesserModel = "anthropic/claude-opus-5.5";
    const sorterModel = DEFAULT_SORTER;
    const pool = ["Homs", "Hama", "Aleppo", "Damascus", "Latakia", "Tartus"];

    let guesserCalls = 0;
    let sorterCalls = 0;

    // Dynamic fake client: guesser asks Q1..Q20, sorter classifies based on title index.
    const fakeChat: ChatClient = {
      async chat(req: ChatRequest): Promise<ChatResponse> {
        if (req.model === guesserModel) {
          guesserCalls++;
          const qNum = guesserCalls;
          return {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [toolCall("ask_question", { question: `Question ${qNum}?` })],
            },
            finishReason: "tool_calls",
            usage: { ...emptyUsage(), calls: 1, promptTokens: 50, completionTokens: 10, cost: 0.05 },
          };
        }
        sorterCalls++;
        // Parse numbered titles from user prompt and answer Y for all except drop last if > 2 left
        const userText = req.messages[1]!.content ?? "";
        const lines = userText.split("\n").filter((l) => /^\d+\.\s/.test(l));
        const out = lines.map((_, i) => `${i + 1} ${lines.length > 2 && i === lines.length - 1 ? "N" : "Y"}`).join("\n");
        return {
          message: { role: "assistant", content: out },
          finishReason: "stop",
          usage: { ...emptyUsage(), calls: 1, promptTokens: 40, completionTokens: 10, cost: 0.05 },
        };
      },
    };

    // First invocation: budget $0.30 -> allows 3 full turns (each turn = $0.05 guesser + $0.05 sorter = $0.10).
    // On turn 4 guesser.next() hits BudgetExceededError before making a 4th call!
    const run1 = await runSearch({
      run: "syria-test",
      category: "place",
      guesserModel,
      sorterModel,
      pool,
      poolCost: 0.02,
      chat: fakeChat,
      budget: new BudgetTracker(0.3),
      rootDir,
      resolveTitleFn: async (t) => t,
      log: () => {},
    });

    expect(run1.stoppedForBudget).toBe(true);
    expect(run1.state.status).toBe("running");
    expect(run1.state.log).toHaveLength(3);
    expect(run1.state.playState).toBeDefined();
    expect(run1.state.guesserSnapshot).toBeDefined();
    expect(guesserCalls).toBe(3);
    expect(sorterCalls).toBe(3);

    // Check saved file on disk has exact checkpoint
    expect(existsSync(run1.searchPath)).toBe(true);
    const saved = JSON.parse(readFileSync(run1.searchPath, "utf8")) as SearchState;
    expect(saved.log).toHaveLength(3);
    expect(saved.cost.search).toBeCloseTo(0.3, 6);

    // Second invocation: budget $0.25 -> allows 2 more full turns + guesser of turn 6, then hits budget mid-turn 6 (sorter)!
    const run2 = await runSearch({
      run: "syria-test",
      category: "place",
      guesserModel,
      sorterModel,
      pool,
      chat: fakeChat,
      budget: new BudgetTracker(0.25),
      rootDir,
      resolveTitleFn: async (t) => t,
      log: () => {},
    });

    expect(run2.resumed).toBe(true);
    expect(run2.stoppedForBudget).toBe(true);
    expect(run2.state.status).toBe("running");
    // Turn 6's guesser ran ($0.05 -> total $0.25) so action is checkpointed, while sorter didn't run yet.
    expect(run2.state.log).toHaveLength(5);
    expect(run2.state.playState?.action).toEqual({ kind: "question", text: "Question 6?" });
    expect(guesserCalls).toBe(6);
    expect(sorterCalls).toBe(5);

    // Third invocation: ample budget -> finishes remaining turns through MAX_TURNS (20) without re-asking Question 6!
    const run3 = await runSearch({
      run: "syria-test",
      category: "place",
      guesserModel,
      sorterModel,
      pool,
      chat: fakeChat,
      budget: new BudgetTracker(5),
      rootDir,
      resolveTitleFn: async (t) => t,
      log: () => {},
    });

    expect(run3.resumed).toBe(true);
    expect(run3.stoppedForBudget).toBe(false);
    expect(run3.state.status).toBe("done");
    expect(run3.state.result?.outcome).toBe("lost");
    expect(run3.state.result?.turnsUsed).toBe(MAX_TURNS);
    expect(run3.state.log).toHaveLength(MAX_TURNS);
    // Exact question sequence Question 1..20 with zero duplicates or gaps
    expect(run3.state.log.map((t) => t.text)).toEqual(
      Array.from({ length: MAX_TURNS }, (_, i) => `Question ${i + 1}?`),
    );
    expect(guesserCalls).toBe(MAX_TURNS);
    expect(sorterCalls).toBe(MAX_TURNS);
    expect(run3.state.survivors).toHaveLength(2);
    expect(run3.state.playState).toBeUndefined();
    expect(run3.state.cost.search).toBeCloseTo(2.0, 6);

    // Calling runSearch again when already done is a no-op
    const run4 = await runSearch({
      run: "syria-test",
      category: "place",
      guesserModel,
      sorterModel,
      pool,
      chat: fakeChat,
      budget: new BudgetTracker(1),
      rootDir,
      resolveTitleFn: async (t) => t,
      log: () => {},
    });
    expect(run4.resumed).toBe(true);
    expect(run4.stoppedForBudget).toBe(false);
    expect(guesserCalls).toBe(MAX_TURNS);
  });

  it("samples pool deterministically for the same seed", () => {
    const items = ["A", "B", "C", "D", "E", "F", "G", "H"];
    expect(samplePool(items, 20, 5)).toEqual(samplePool(items, 20, 5));
    expect(samplePool(items, 20, 5)).toHaveLength(5);
    expect(samplePool(items, 20)).toHaveLength(items.length);
  });

  it("rejects lexicographic questions with invalid_question without shrinking the pool or calling the sorter", async () => {
    let sorterCalls = 0;
    const sorterClient: ChatClient = {
      async chat(): Promise<ChatResponse> {
        sorterCalls++;
        return {
          message: { role: "assistant", content: "1 Y\n2 N" },
          finishReason: "stop",
          usage: { ...emptyUsage(), calls: 1, cost: 0.01 },
        };
      },
    };
    const adv = new SchrodingerAnswerer({
      category: "creative work",
      pool: ["Euthyphro", "Meno", "Phaedo"],
      sorterClient,
      sorterModel: "anthropic/claude-haiku-5.5",
    });

    const res = await adv.answer("Does the title start with a letter between A and L?");
    expect(res.answer).toBe("invalid_question");
    expect(sorterCalls).toBe(0);
    expect(adv.pool).toEqual(["Euthyphro", "Meno", "Phaedo"]);
    expect(adv.log).toHaveLength(1);
    expect(adv.log[0]).toMatchObject({
      turn: 1,
      kind: "question",
      answer: "invalid_question",
      poolAfter: 3,
    });
  });

  it("forwards model@effort on guesserModel in runSearch", async () => {
    const rootDir = makeTempDir();
    const seen: Array<{ model: string; effort?: string }> = [];
    const fakeChat: ChatClient = {
      async chat(req: ChatRequest): Promise<ChatResponse> {
        if (req.model === "google/gemini-4-neon") {
          seen.push({ model: req.model, effort: req.reasoningEffort });
          return {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "g1", type: "function", function: { name: "make_guess", arguments: JSON.stringify({ guess: "Homs" }) } }],
            },
            finishReason: "tool_calls",
            usage: { ...emptyUsage(), calls: 1, cost: 0.01 },
          };
        }
        return {
          message: { role: "assistant", content: "1 Y" },
          finishReason: "stop",
          usage: { ...emptyUsage(), calls: 1, cost: 0.01 },
        };
      },
    };

    const res = await runSearch({
      run: "effort-test",
      category: "place",
      guesserModel: "google/gemini-4-neon@high",
      sorterModel: "anthropic/claude-haiku-5.5",
      pool: ["Homs"],
      chat: fakeChat,
      budget: new BudgetTracker(1),
      rootDir,
      resolveTitleFn: async (t) => t,
      log: () => {},
    });

    expect(res.state.status).toBe("done");
    expect(res.state.guesser).toBe("google/gemini-4-neon@high");
    expect(seen).toEqual([{ model: "google/gemini-4-neon", effort: "high" }]);
  });
});
