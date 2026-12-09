import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BudgetTracker,
  type CandidatesReport,
  DEFAULT_ANSWERER,
  DEFAULT_SEARCH_GUESSER,
  DEFAULT_SORTER,
  type SearchState,
  adversarialPaths,
  buildPool,
  defaultScreenGuessers,
  fetchCategoryRawPool,
  parseAdversarialArgs,
  runAdversarial,
  runScreen,
  runVerify,
  verifyOne,
} from "../src/bench/adversarial";
import { createBenchChat } from "../src/bench/cli";
import { GUESSERS } from "../src/bench/config";
import type { ChatClient, ChatRequest, ChatResponse } from "../src/engine/chat";
import type { JevClient, JevQuestion, JevResult } from "../src/engine/jev";
import { parseGuesserSpec } from "../src/engine/scoring";
import { emptyUsage } from "../src/engine/types";
import type { Article } from "../src/engine/wiki";
import { ScriptedClient, reply, toolCall } from "./helpers";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tq-adv-pipe-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function fakeArticle(title: string, revid: number, body = "Some facts about the topic."): Article {
  return {
    title,
    revid,
    markdown: `# ${title}\n\nSource: https://en.wikipedia.org/w/index.php?title=${encodeURIComponent(title)}&oldid=${revid}\n\n${body}\n`,
    summary: body,
  };
}

function makeFakeJev(costPerCall = 0.002): { jev: JevClient; calls: number } {
  const state = { calls: 0 };
  const jev: JevClient = {
    async decide(context: unknown, questions: Record<string, JevQuestion>): Promise<JevResult> {
      state.calls++;
      const ctx = (context ?? {}) as Record<string, unknown>;
      const same = String(ctx.guess ?? "").toLowerCase() === String(ctx.target ?? "").toLowerCase();
      const answers: JevResult["answers"] = {};
      for (const key of Object.keys(questions)) {
        answers[key] = { type: "noul", noul: same ? 0.99 : 0.05 };
      }
      return { answers, usage: { ...emptyUsage(), calls: 1, cost: costPerCall } };
    },
  };
  return {
    jev,
    get calls() {
      return state.calls;
    },
  };
}

describe("adversarial pool building, budget stop, and resume", () => {
  it("fetches vital links and infobox template searches with pagination, deduplicates, and filters list pages", async () => {
    const urls: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("prop=links") && !url.includes("plcontinue")) {
        return new Response(
          JSON.stringify({
            continue: { plcontinue: "1|0|Next", continue: "||" },
            query: {
              pages: [
                {
                  links: [
                    { title: "Pizza" },
                    { title: "List of foods" },
                    { title: "Sushi" },
                  ],
                },
              ],
            },
          }),
        );
      }
      if (url.includes("prop=links") && url.includes("plcontinue")) {
        return new Response(
          JSON.stringify({
            batchcomplete: true,
            query: {
              pages: [{ links: [{ title: "Sushi" }, { title: "Kimchi" }] }],
            },
          }),
        );
      }
      if (url.includes("list=search") && url.includes("sroffset=0")) {
        return new Response(
          JSON.stringify({
            continue: { sroffset: 2 },
            query: {
              search: [{ title: "Espresso" }, { title: "Pizza" }],
            },
          }),
        );
      }
      return new Response(
        JSON.stringify({
          batchcomplete: true,
          query: {
            search: [{ title: "Matcha" }, { title: "Tea (disambiguation)" }],
          },
        }),
      );
    };

    const res = await fetchCategoryRawPool("food", {
      sources: [
        { kind: "vital", page: "Wikipedia:Vital articles/Test" },
        { kind: "template", template: "Infobox beverage", limit: 3 },
      ],
      fetchFn,
    });

    expect(res.titles).toEqual(["Pizza", "Sushi", "Kimchi", "Espresso", "Matcha"]);
    expect(urls).toHaveLength(4);
  });

  it("filters pool with CATEGORY_DEFINITIONS, pauses on budget, and resumes remaining chunks", async () => {
    const rootDir = makeTempDir();
    const fetchFn: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          batchcomplete: true,
          query: {
            pages: [
              {
                links: [
                  { title: "Tiger" },
                  { title: "Labrador Retriever" },
                  { title: "Penguin" },
                  { title: "Moth" },
                ],
              },
            ],
          },
        }),
      );

    let calls = 0;
    const sorterChat: ChatClient = {
      async chat(req: ChatRequest): Promise<ChatResponse> {
        calls++;
        const user = req.messages[1]!.content ?? "";
        expect(user).toContain("A kind of animal");
        if (user.includes("Tiger")) {
          // Chunk 1: Tiger=Y, Labrador Retriever=N
          return reply("1 Y\n2 N", undefined, 0.05);
        }
        // Chunk 2: Penguin=Y, Moth=Y
        return reply("1 Y\n2 Y", undefined, 0.05);
      },
    };

    // Budget $0.05 allows 1 chunk (chunkSize 2), then pauses before chunk 2
    const first = await buildPool({
      category: "animal",
      sorterModel: DEFAULT_SORTER,
      chat: sorterChat,
      budget: new BudgetTracker(0.05),
      rootDir,
      chunkSize: 2,
      concurrency: 1,
      sources: [{ kind: "vital", page: "Test" }],
      fetchFn,
      log: () => {},
    });

    expect(first.stoppedForBudget).toBe(true);
    expect(first.complete).toBe(false);
    expect(first.titles).toEqual(["Tiger"]);
    expect(calls).toBe(1);

    // Resume with $0.10: skips Tiger & Labrador Retriever, sorts only chunk 2
    const second = await buildPool({
      category: "animal",
      sorterModel: DEFAULT_SORTER,
      chat: sorterChat,
      budget: new BudgetTracker(0.1),
      rootDir,
      chunkSize: 2,
      concurrency: 1,
      sources: [{ kind: "vital", page: "Test" }],
      fetchFn,
      log: () => {},
    });

    expect(second.stoppedForBudget).toBe(false);
    expect(second.complete).toBe(true);
    expect(second.titles).toEqual(["Tiger", "Penguin", "Moth"]);
    expect(calls).toBe(2);
    expect(second.cost).toBeCloseTo(0.1, 6);

    // Third call hits cache with 0 model calls
    const third = await buildPool({
      category: "animal",
      sorterModel: DEFAULT_SORTER,
      chat: sorterChat,
      budget: new BudgetTracker(0.1),
      rootDir,
      chunkSize: 2,
      concurrency: 1,
      sources: [{ kind: "vital", page: "Test" }],
      fetchFn,
      log: () => {},
    });
    expect(third.cached).toBe(true);
    expect(third.titles).toEqual(["Tiger", "Penguin", "Moth"]);
    expect(calls).toBe(2);
  });
});

describe("adversarial verify: first-mismatch stop, budget stop, and resume", () => {
  it("verifyOne stops immediately at the first mismatched answer", async () => {
    const client = new ScriptedClient([
      reply("Yes\nIt is in Asia [L5].", undefined, 0.01),
      reply("Yes\nIt is a capital [L5].", undefined, 0.01),
      // Should NEVER be reached because Q2 wanted "no"
      reply("No\nUnreachable.", undefined, 0.01),
    ]);

    const out = await verifyOne({
      asked: "Damascus",
      category: "place",
      questions: [
        { turn: 1, kind: "question", text: "Is it in Asia?", answer: "yes", poolAfter: 10 },
        { turn: 2, kind: "question", text: "Is it a national capital?", answer: "no", poolAfter: 5 },
        { turn: 3, kind: "question", text: "Is it coastal?", answer: "no", poolAfter: 2 },
      ],
      answererModel: DEFAULT_ANSWERER,
      chat: client,
      fetchArticleFn: async (t) => fakeArticle(t, 1001, "Damascus is the capital of Syria in Asia."),
    });

    expect(out.result.pass).toBe(false);
    expect(out.result.failedAt).toBe(2);
    expect(out.result.said).toBe("yes");
    expect(out.result.wanted).toBe("no");
    expect(out.result.answers).toHaveLength(2);
    expect(client.requests).toHaveLength(2);
  });

  it("runVerify skips guessed survivors, stops at want, pauses on budget without failing interrupted survivor, and resumes", async () => {
    const rootDir = makeTempDir();
    const search: SearchState = {
      run: "v-test",
      category: "place",
      guesser: "openai/gpt-5.6-sol",
      sorter: DEFAULT_SORTER,
      seed: 20,
      poolSizeInitial: 10,
      status: "done",
      log: [
        { turn: 1, kind: "question", text: "Is it in Syria?", answer: "yes", poolAfter: 4 },
        { turn: 2, kind: "question", text: "Is it a capital?", answer: "no", poolAfter: 3 },
        { turn: 3, kind: "guess", text: "Aleppo", correct: false, removed: 1, poolAfter: 3 },
      ],
      pool: ["Aleppo", "Damascus", "Homs", "Hama", "Idlib"],
      survivors: ["Aleppo", "Damascus", "Homs", "Hama", "Idlib"],
      cost: { pool: 0.02, search: 0.15 },
    };

    const callsByTitle: string[] = [];
    const fakeChat: ChatClient = {
      async chat(req: ChatRequest): Promise<ChatResponse> {
        const sys = req.messages[0]!.content ?? "";
        const lastUser = req.messages[req.messages.length - 1]!.content ?? "";
        const titleMatch = sys.match(/The secret answer is:\s+(.+?)\s+\(category:/);
        const title = titleMatch?.[1]?.trim() ?? "unknown";
        callsByTitle.push(title);

        if (lastUser.includes("Syria")) return reply("Yes\nIn Syria [L5].", undefined, 0.02);
        if (title === "Damascus") return reply("Yes\nCapital [L5].", undefined, 0.02);
        return reply("No\nNot a capital [L5].", undefined, 0.02);
      },
    };

    const fetchArticleFn = async (t: string) => fakeArticle(t, 2000 + t.length, `${t} is a city in Syria.`);

    // First verify run: budget $0.06 -> Damascus fails at Q2 ($0.04), Homs gets Q1 ($0.02) and hits budget before Q2!
    const v1 = await runVerify({
      run: "v-test",
      search,
      want: 2,
      tries: 10,
      concurrency: 1,
      chat: fakeChat,
      budget: new BudgetTracker(0.06),
      rootDir,
      fetchArticleFn,
      log: () => {},
    });

    expect(v1.stoppedForBudget).toBe(true);
    // Aleppo was skipped (guessed); Damascus recorded as fail; Homs NOT marked failed because budget interrupted it
    expect(v1.state.results.map((r) => [r.asked, r.pass])).toEqual([["Damascus", false]]);

    // Resume verify with ample budget: skips Damascus, passes Homs & Hama, stops at want=2 (never tries Idlib!)
    const v2 = await runVerify({
      run: "v-test",
      search,
      want: 2,
      tries: 10,
      concurrency: 1,
      chat: fakeChat,
      budget: new BudgetTracker(1),
      rootDir,
      fetchArticleFn,
      log: () => {},
    });

    expect(v2.stoppedForBudget).toBe(false);
    expect(v2.passed.map((r) => r.title)).toEqual(["Homs", "Hama"]);
    expect(v2.state.results.map((r) => [r.asked, r.pass])).toEqual([
      ["Damascus", false],
      ["Homs", true],
      ["Hama", true],
    ]);
    expect(callsByTitle).not.toContain("Aleppo");
    expect(callsByTitle).not.toContain("Idlib");
    // Verified article snapshots cached on disk
    const p = adversarialPaths(rootDir);
    expect(existsSync(p.articleMd("v-test", "homs"))).toBe(true);
    expect(existsSync(p.articleMd("v-test", "hama"))).toBe(true);
  });
});

describe("adversarial screen, full pipeline, and CLI wiring", () => {
  it("picks 3 bare, deduplicated default screen guessers from GUESSERS excluding search guesser across vendors", () => {
    expect(DEFAULT_SEARCH_GUESSER).toBe("anthropic/claude-opus-5.5");
    expect(DEFAULT_SEARCH_GUESSER).not.toContain("@");

    const bareGuessers = [...new Set(GUESSERS.map((g) => parseGuesserSpec(g).model))];
    for (const searchGuesser of [...GUESSERS, DEFAULT_SEARCH_GUESSER]) {
      const bareSearch = parseGuesserSpec(searchGuesser).model;
      const panel = defaultScreenGuessers(searchGuesser);
      expect(panel).toHaveLength(3);
      expect(panel).not.toContain(bareSearch);
      expect(new Set(panel).size).toBe(3);
      for (const m of panel) {
        expect(m).not.toContain("@");
        expect(bareGuessers).toContain(m);
      }
      const vendors = new Set(panel.map((m) => m.split("/")[0]));
      expect(vendors.size).toBe(3);
    }

    // Even when requesting more models than distinct vendors, repeated @effort entries are deduplicated.
    const wide = defaultScreenGuessers("anthropic/claude-opus-5.5@high", 25);
    expect(wide).not.toContain("anthropic/claude-opus-5.5");
    expect(new Set(wide).size).toBe(wide.length);
    expect(wide.length).toBe(bareGuessers.length - 1);
    for (const m of wide) expect(m).not.toContain("@");
  });

  it("screens verified candidates, writes transcripts and candidates.json, pauses on budget, and resumes", async () => {
    const rootDir = makeTempDir();
    const search: SearchState = {
      run: "screen-test",
      category: "place",
      guesser: "openai/gpt-5.6-sol",
      sorter: DEFAULT_SORTER,
      seed: 20,
      poolSizeInitial: 5,
      status: "done",
      log: [{ turn: 1, kind: "question", text: "Is it in Syria?", answer: "yes", poolAfter: 2 }],
      pool: ["Homs", "Hama"],
      survivors: ["Homs", "Hama"],
      cost: { pool: 0.01, search: 0.05 },
    };
    const verify = {
      answerer: DEFAULT_ANSWERER,
      want: 2,
      tries: 10,
      results: [
        { asked: "Homs", title: "Homs", slug: "homs", revid: 101, pass: true, answers: [] },
        { asked: "Hama", title: "Hama", slug: "hama", revid: 102, pass: true, answers: [] },
      ],
      cost: 0.03,
    };

    const panel = ["anthropic/claude-opus-5.5", "google/gemini-4-neon"];
    // Opus guesses "Homs" immediately on turn 1 (wins Homs, loses Hama); Neon always guesses "Aleppo" (loses both).
    let chatCalls = 0;
    const answererBare = parseGuesserSpec(DEFAULT_ANSWERER).model;
    const screenChat: ChatClient = {
      async chat(req: ChatRequest): Promise<ChatResponse> {
        chatCalls++;
        const sys = req.messages[0]!.content ?? "";
        if (req.model === answererBare && sys.includes("The secret answer is:")) {
          return reply("No\nNot that [L1].", undefined, 0.005);
        }
        const guess = req.model === "anthropic/claude-opus-5.5" ? "Homs" : "Aleppo";
        return reply(null, [toolCall("make_guess", { guess })], 0.005);
      },
    };
    const fakeJev = makeFakeJev(0.002);

    // First screen invocation: budget $0.01 -> enough for 1 quick winning game (Homs vs Opus = $0.005 alias match, 0 Jev calls),
    // then next game (Homs vs Neon) hits budget partway through 20 wrong guesses.
    const s1 = await runScreen({
      run: "screen-test",
      search,
      verify,
      screenGuessers: panel,
      screenTrials: 1,
      concurrency: 1,
      chat: screenChat,
      jev: fakeJev.jev,
      budget: new BudgetTracker(0.01),
      rootDir,
      fetchArticleFn: async (t) => fakeArticle(t, t === "Homs" ? 101 : 102, `${t} is a city.`),
      fetchRedirectsFn: async () => [],
      log: () => {},
    });

    expect(s1.stoppedForBudget).toBe(true);
    const homsBefore = s1.report.candidates.find((c) => c.title === "Homs")!;
    expect(homsBefore.screen.games).toBe(1);
    expect(homsBefore.screen.wins).toBe(1);

    const callsAfterFirst = chatCalls;

    // Resume screen with ample budget: skips Homs vs Opus, completes remaining 3 games
    const s2 = await runScreen({
      run: "screen-test",
      search,
      verify,
      screenGuessers: panel,
      screenTrials: 1,
      concurrency: 1,
      chat: screenChat,
      jev: fakeJev.jev,
      budget: new BudgetTracker(5),
      rootDir,
      fetchArticleFn: async (t) => fakeArticle(t, t === "Homs" ? 101 : 102, `${t} is a city.`),
      fetchRedirectsFn: async () => [],
      log: () => {},
    });

    expect(s2.stoppedForBudget).toBe(false);
    expect(chatCalls).toBeGreaterThan(callsAfterFirst);

    const report = JSON.parse(readFileSync(s2.candidatesPath, "utf8")) as CandidatesReport;
    expect(report.run).toBe("screen-test");
    expect(report.searchGuesser).toBe("openai/gpt-5.6-sol");
    expect(report.survivorsLeft).toBe(2);
    expect(report.cost.pool).toBeCloseTo(0.01, 6);
    expect(report.cost.search).toBeCloseTo(0.05, 6);
    expect(report.cost.verify).toBeCloseTo(0.03, 6);
    expect(report.cost.screen).toBeGreaterThan(0);
    expect(report.cost.total).toBeCloseTo(
      report.cost.pool + report.cost.search + report.cost.verify + report.cost.screen,
      6,
    );

    // Sorted with hardest (fewest screen wins) first: Hama (0/2 wins) before Homs (1/2 wins)
    expect(report.candidates.map((c) => [c.title, c.screen.wins, c.screen.games])).toEqual([
      ["Hama", 0, 2],
      ["Homs", 1, 2],
    ]);
    for (const c of report.candidates) {
      expect(c.foundAgainst).toBe("openai/gpt-5.6-sol");
      expect(c.category).toBe("place");
      expect(c.revid).toBeTypeOf("number");
      for (const r of c.screen.results) {
        expect(existsSync(join(rootDir, "screen-test", r.transcript))).toBe(true);
      }
    }
  });

  it("parses CLI args, requires --budget, validates categories, and fails fast on missing keys", async () => {
    expect(() => parseAdversarialArgs(["--category", "place"])).toThrow(/--budget is required/);
    expect(() => parseAdversarialArgs(["--budget", "0", "--category", "place"])).toThrow(/positive number/);
    expect(() => parseAdversarialArgs(["--budget", "1", "--category", "spaceship"])).toThrow(/unknown category/);
    expect(() => parseAdversarialArgs(["bogus", "--budget", "1"])).toThrow(/unknown adversarial phase/);

    const parsed = parseAdversarialArgs([
      "search",
      "--run",
      "s3-food",
      "--category",
      "food",
      "--budget",
      "0.75",
      "--guesser",
      "openai/gpt-5.6-sol",
      "--want",
      "3",
      "--screen-guessers",
      "anthropic/claude-opus-5.5,google/gemini-4-neon",
      "--route",
      "openrouter",
    ]);
    expect(parsed.command).toBe("search");
    expect(parsed.run).toBe("s3-food");
    expect(parsed.category).toBe("food");
    expect(parsed.budget).toBe(0.75);
    expect(parsed.sorter).toBe(DEFAULT_SORTER);
    expect(parsed.guesser).toBe("openai/gpt-5.6-sol");
    expect(parsed.want).toBe(3);
    expect(parsed.screenGuessers).toEqual(["anthropic/claude-opus-5.5", "google/gemini-4-neon"]);
    expect(parsed.route).toBe("openrouter");

    // Fail-fast missing API key check via createBenchChat (never falls back to OpenRouter)
    const rootDir = makeTempDir();
    await expect(
      runAdversarial(parseAdversarialArgs(["search", "--run", "k", "--category", "food", "--budget", "1", "--guesser", "openai/gpt-5.6-sol", "--route", "openai=openai,anthropic=anthropic"]), {
        createBenchChat,
        env: { ANTHROPIC_API_KEY: "an-k", OPENROUTER_API_KEY: "or-k" },
        rootDir,
        log: () => {},
      }),
    ).rejects.toThrow(/OPENAI_API_KEY/);

    // Missing JEV_API_KEY fails fast on "all" before running pool/search
    let fetchedWiki = false;
    await expect(
      runAdversarial(
        parseAdversarialArgs([
          "all",
          "--run",
          "k2",
          "--category",
          "food",
          "--budget",
          "1",
          "--route",
          "openrouter",
        ]),
        {
          createBenchChat,
          env: { OPENROUTER_API_KEY: "or-k" },
          rootDir,
          fetchFn: async () => {
            fetchedWiki = true;
            return new Response("{}");
          },
          log: () => {},
        },
      ),
    ).rejects.toThrow(/JEV_API_KEY/);
    expect(fetchedWiki).toBe(false);
  });

  it("runs the full all-phase pipeline end-to-end with fake clients and enforces shared budget", async () => {
    const rootDir = makeTempDir();
    const fetchFn: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          batchcomplete: true,
          query: {
            pages: [{ links: [{ title: "Homs" }, { title: "Hama" }, { title: "Not a Place" }] }],
          },
        }),
      );

    const answererBare = parseGuesserSpec(DEFAULT_ANSWERER).model;
    const fakeChat: ChatClient = {
      async chat(req: ChatRequest): Promise<ChatResponse> {
        const sys = req.messages[0]!.content ?? "";
        const lastUser = req.messages[req.messages.length - 1]!.content ?? "";
        // Answerer (verify + screen) — check system prompt first since DEFAULT_SORTER and DEFAULT_ANSWERER can share a model
        if (req.model === answererBare && sys.includes("The secret answer is:")) {
          return reply("Yes\nMatches article [L5].", undefined, 0.001);
        }
        // Sorter
        if (req.model === DEFAULT_SORTER) {
          const lines = lastUser.split("\n").filter((l) => /^\d+\.\s/.test(l));
          if (lastUser.includes("Does this title fit this definition?")) {
            const out = lines.map((l, i) => `${i + 1} ${l.includes("Not a Place") ? "N" : "Y"}`).join("\n");
            return reply(out, undefined, 0.005);
          }
          const out = lines.map((_, i) => `${i + 1} Y`).join("\n");
          return reply(out, undefined, 0.001);
        }
        // Search guesser asks questions; screen guessers guess wrong so they lose
        if (req.model === "openai/gpt-5.6-sol") {
          return reply(null, [toolCall("ask_question", { question: "Is it a city?" })], 0.001);
        }
        return reply(null, [toolCall("make_guess", { guess: "Aleppo" })], 0.001);
      },
    };

    const fakeJev = makeFakeJev(0.001);
    const out = await runAdversarial(
      parseAdversarialArgs([
        "all",
        "--run",
        "e2e",
        "--category",
        "place",
        "--budget",
        "5",
        "--guesser",
        "openai/gpt-5.6-sol",
        "--want",
        "1",
        "--screen-guessers",
        "anthropic/claude-opus-5.5,google/gemini-4-neon",
      ]),
      {
        createBenchChat,
        chat: fakeChat,
        jev: fakeJev.jev,
        rootDir,
        sources: [{ kind: "vital", page: "TestPlaces" }],
        fetchFn,
        fetchArticleFn: async (t) => fakeArticle(t, 5000 + t.length, `${t} is a city in Syria.`),
        fetchRedirectsFn: async () => [],
        resolveTitleFn: async (t) => t,
        log: () => {},
      },
    );

    expect(out.stoppedForBudget).toBe(false);
    expect(out.pool?.titles).toEqual(["Homs", "Hama"]);
    expect(out.search?.state.status).toBe("done");
    expect(out.verify?.passed).toHaveLength(1);
    expect(out.report?.candidates).toHaveLength(1);
    expect(out.report?.candidates[0]!.screen.games).toBe(2);
    expect(out.report?.candidates[0]!.screen.wins).toBe(0);
    expect(out.spent).toBeGreaterThan(0);

    const p = adversarialPaths(rootDir);
    expect(existsSync(p.rawPool("place"))).toBe(true);
    expect(existsSync(p.filteredPool("place"))).toBe(true);
    expect(existsSync(p.searchState("e2e"))).toBe(true);
    expect(existsSync(p.verifyState("e2e"))).toBe(true);
    expect(existsSync(p.candidates("e2e"))).toBe(true);
  });

  it("enforces a single shared --budget across all phases and resumes cleanly via all", async () => {
    const rootDir = makeTempDir();
    const fetchFn: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          batchcomplete: true,
          query: { pages: [{ links: [{ title: "Homs" }, { title: "Hama" }] }] },
        }),
      );

    let sorterCalls = 0;
    let searchGuesserCalls = 0;
    let verifyCalls = 0;
    let screenGuesserCalls = 0;
    let verifiedTitle = "Homs";

    const answererBare = parseGuesserSpec(DEFAULT_ANSWERER).model;
    const fakeChat: ChatClient = {
      async chat(req: ChatRequest): Promise<ChatResponse> {
        const sys = req.messages[0]!.content ?? "";
        const lastUser = req.messages[req.messages.length - 1]!.content ?? "";
        if (req.model === answererBare && sys.includes("The secret answer is:")) {
          verifyCalls++;
          const m = sys.match(/The secret answer is:\s+(.+?)\s+\(category:/);
          if (m?.[1]) verifiedTitle = m[1].trim();
          return reply("Yes\nMatches [L5].", undefined, 0.005);
        }
        if (req.model === DEFAULT_SORTER) {
          sorterCalls++;
          const lines = lastUser.split("\n").filter((l) => /^\d+\.\s/.test(l));
          return reply(lines.map((_, i) => `${i + 1} Y`).join("\n"), undefined, 0.005);
        }
        if (req.model === "openai/gpt-5.6-sol") {
          searchGuesserCalls++;
          return reply(null, [toolCall("ask_question", { question: `Q${searchGuesserCalls}?` })], 0.005);
        }
        // Screen guessers: opus wins immediately on turn 1 (alias match), neon guesses wrong
        screenGuesserCalls++;
        const guess = req.model === "anthropic/claude-opus-5.5" ? verifiedTitle : "Aleppo";
        return reply(null, [toolCall("make_guess", { guess })], 0.005);
      },
    };
    const fakeJev = makeFakeJev(0.005);

    const commonDeps = {
      createBenchChat,
      chat: fakeChat,
      jev: fakeJev.jev,
      rootDir,
      sources: [{ kind: "vital" as const, page: "TestPlaces" }],
      fetchFn,
      fetchArticleFn: async (t: string) => fakeArticle(t, 6000 + t.length, `${t} is a city.`),
      fetchRedirectsFn: async () => [],
      resolveTitleFn: async (t: string) => t,
      log: () => {},
    };

    // Pool ($0.005) + Search (20*($0.005+$0.005)=$0.20) + Verify Homs (20*$0.005=$0.10) = $0.305.
    // Give budget $0.32 -> finishes pool, search, verify, and 1 screen game (opus wins Homs for $0.005 -> $0.31),
    // then stops during neon's screen game!
    const pass1 = await runAdversarial(
      parseAdversarialArgs([
        "all",
        "--run",
        "shared-budget",
        "--category",
        "place",
        "--budget",
        "0.32",
        "--guesser",
        "openai/gpt-5.6-sol",
        "--want",
        "1",
        "--concurrency",
        "1",
        "--screen-guessers",
        "anthropic/claude-opus-5.5,google/gemini-4-neon",
      ]),
      commonDeps,
    );

    expect(pass1.stoppedForBudget).toBe(true);
    expect(pass1.pool?.complete).toBe(true);
    expect(pass1.search?.state.status).toBe("done");
    expect(pass1.verify?.passed).toHaveLength(1);
    expect(pass1.report?.candidates[0]!.screen.games).toBe(1);
    expect(pass1.report?.candidates[0]!.screen.wins).toBe(1);

    const sorterAfter1 = sorterCalls;
    const searchAfter1 = searchGuesserCalls;
    const verifyAfter1 = verifyCalls;

    // Resume via "all" with more budget: pool, search, verify, and opus screen game are all skipped!
    const pass2 = await runAdversarial(
      parseAdversarialArgs([
        "all",
        "--run",
        "shared-budget",
        "--category",
        "place",
        "--budget",
        "5",
        "--guesser",
        "openai/gpt-5.6-sol",
        "--want",
        "1",
        "--concurrency",
        "1",
        "--screen-guessers",
        "anthropic/claude-opus-5.5,google/gemini-4-neon",
      ]),
      commonDeps,
    );

    expect(pass2.stoppedForBudget).toBe(false);
    expect(sorterCalls).toBe(sorterAfter1);
    expect(searchGuesserCalls).toBe(searchAfter1);
    expect(verifyCalls).toBe(verifyAfter1);
    expect(screenGuesserCalls).toBeGreaterThan(2);
    expect(pass2.report?.candidates[0]!.screen.games).toBe(2);
    expect(pass2.report?.candidates[0]!.screen.wins).toBe(1);
    expect(pass2.report?.cost.screen).toBeGreaterThan(0.005);
  });
});
