import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ARTICLES_DIR,
  MAX_SNAPSHOTS,
  buildAnswererSnapshot,
  buildHistoryEvents,
  loadSnapshots,
  runSingleSnapshot,
  runWithMajorityRetry,
  validateSnapshots,
  type SnapshotCase,
} from "../evals/lib";
import { filterSnapshots, main, requireEvalEnv } from "../evals/run";
import { LlmAnswerer } from "../src/engine/answerer";
import type { JevClient, JevQuestion } from "../src/engine/jev";
import { formatHumanHistory } from "../src/engine/judge";
import { emptyUsage } from "../src/engine/types";
import { ScriptedClient, reply } from "./helpers";

const fakeJev = (answer: (state: unknown, q: Record<string, JevQuestion>) => Record<string, any>) => {
  const calls: unknown[] = [];
  const jev: JevClient = {
    async decide(state, questions) {
      calls.push(state);
      return {
        answers: answer(state, questions),
        usage: { ...emptyUsage(), calls: 1, promptTokens: 50, cost: 0.00002 },
      };
    },
  };
  return { jev, calls };
};

const sampleCase = (overrides: Partial<SnapshotCase> = {}): SnapshotCase => ({
  id: "sample-case",
  why: "Regression check",
  target: {
    title: "The Hobbit",
    category: "creative work",
    redirects: ["The Hobbit, or There and Back Again"],
    themes: ["J. R. R. Tolkien fantasy novel"],
  },
  article: "the-hobbit.md",
  history: [],
  input: "Book",
  expect: ["yes"],
  ...overrides,
});

describe("evals/snapshots.json fixtures", () => {
  it("passes schema validation, stays within MAX_SNAPSHOTS, and references real frozen articles", () => {
    const raw = loadSnapshots();
    const cases = validateSnapshots(raw);
    expect(cases.length).toBeGreaterThanOrEqual(14);
    expect(cases.length).toBeLessThanOrEqual(MAX_SNAPSHOTS);

    const uniqueArticles = new Set(cases.map((c) => c.article));
    expect(uniqueArticles.size).toBeGreaterThanOrEqual(5);
    for (const file of uniqueArticles) {
      const md = readFileSync(join(ARTICLES_DIR, file), "utf8");
      expect(md).toMatch(/^# .+\n\nSource: https:\/\/en\.wikipedia\.org\/w\/index\.php\?title=.+&oldid=\d+\n\n/);
    }
  });

  it("rejects suites exceeding MAX_SNAPSHOTS", () => {
    const tooMany = Array.from({ length: MAX_SNAPSHOTS + 1 }, (_, i) => sampleCase({ id: `case-${i}` }));
    expect(() => validateSnapshots(tooMany)).toThrow(/MAX_SNAPSHOTS=25/);
  });

  it("rejects duplicate ids, empty why/expect, invalid category/answer, and missing/unsafe article paths", () => {
    expect(() => validateSnapshots([sampleCase({ id: "dup" }), sampleCase({ id: "dup" })])).toThrow(/duplicate id/);
    expect(() => validateSnapshots([sampleCase({ why: "   " })])).toThrow(/why must be a non-empty string/);
    expect(() => validateSnapshots([sampleCase({ expect: [] })])).toThrow(/expect must be a non-empty array/);
    expect(() => validateSnapshots([sampleCase({ expect: ["maybe" as never] })])).toThrow(/invalid expect verdict/);
    expect(() =>
      validateSnapshots([sampleCase({ target: { title: "X", category: "spaceship" as never } })]),
    ).toThrow(/target\.category/);
    expect(() =>
      validateSnapshots([sampleCase({ history: [{ q: "Alive?", a: "maybe" as never }] })]),
    ).toThrow(/history\[0\]\.a/);
    expect(() => validateSnapshots([sampleCase({ article: "does-not-exist.md" })])).toThrow(/missing frozen article/);
    expect(() => validateSnapshots([sampleCase({ article: "../snapshots.json" })])).toThrow(/plain filename/);
  });
});

describe("history injection helpers", () => {
  it("buildHistoryEvents produces 1-indexed QuestionEvents compatible with formatHumanHistory", () => {
    const events = buildHistoryEvents([
      { q: "Book", a: "yes", reason: "It is a novel [L5]." },
      { q: "Is it set in the real world?", a: "no" },
      { q: "Characters are mainl", a: "invalid_question" },
    ]);
    expect(events).toHaveLength(3);
    expect(events.map((e) => ({ type: e.type, turn: e.turn, question: e.question, answer: e.answer, reason: e.reason }))).toEqual([
      { type: "question", turn: 1, question: "Book", answer: "yes", reason: "It is a novel [L5]." },
      { type: "question", turn: 2, question: "Is it set in the real world?", answer: "no", reason: "" },
      { type: "question", turn: 3, question: "Characters are mainl", answer: "invalid_question", reason: "" },
    ]);
    expect(formatHumanHistory(events)).toEqual([
      { turn: 1, question: "Book", answer: "Yes" },
      { turn: 2, question: "Is it set in the real world?", answer: "No" },
      { turn: 3, question: "Characters are mainl", answer: "Invalid question" },
    ]);
  });

  it("buildAnswererSnapshot injects synthetic user/assistant turns into LlmAnswerer for 1-call Turn N", async () => {
    const snapshot = buildAnswererSnapshot([
      { q: "Book", a: "yes", reason: "Children's fantasy novel [L5]." },
      { q: "Is it set in the real world?", a: "no" },
    ]);
    expect(snapshot.messages).toEqual([
      { role: "user", content: "Book" },
      { role: "assistant", content: "Yes\nChildren's fantasy novel [L5]." },
      { role: "user", content: "Is it set in the real world?" },
      { role: "assistant", content: "No" },
    ]);
    expect(snapshot.usage).toEqual(emptyUsage());

    const chat = new ScriptedClient([reply("No\nThe secret is The Hobbit, not The Wind in the Willows [L5].")]);
    const answerer = new LlmAnswerer(
      chat,
      "anthropic/claude-haiku-5.5",
      { title: "The Hobbit", category: "creative work" },
      "# The Hobbit\n\nSource: https://en.wikipedia.org/wiki/The_Hobbit\n\nFantasy novel.",
      true,
    ).restore(snapshot);

    const res = await answerer.answer("Wind in the willows");
    expect(res.answer).toBe("no");
    expect(chat.requests).toHaveLength(1);
    expect(chat.requests[0]!.messages).toEqual([
      expect.objectContaining({ role: "system" }),
      { role: "user", content: "Book" },
      { role: "assistant", content: "Yes\nChildren's fantasy novel [L5]." },
      { role: "user", content: "Is it set in the real world?" },
      { role: "assistant", content: "No" },
      { role: "user", content: "Wind in the willows" },
    ]);
  });
});

describe("runSingleSnapshot", () => {
  const article = "# Alexander the Great\n\nSource: https://en.wikipedia.org/w/index.php?title=Alexander&oldid=1\n\nAlexander III of Macedon was king of Macedon.\n";

  it("returns 'correct' via fast-path alias match with zero Jev or LLM calls", async () => {
    const { jev, calls } = fakeJev(() => ({}));
    const chat = new ScriptedClient([]);
    const res = await runSingleSnapshot(sampleCase({ input: "The Hobbit", expect: ["correct"] }), {
      chat,
      jev,
      model: "anthropic/claude-haiku-5.5",
      readArticle: () => "# The Hobbit\n\nSource: https://example.com\n\nA fantasy novel.\n",
    });
    expect(res.verdict).toBe("correct");
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(0);
    expect(chat.requests).toHaveLength(0);
    expect(res.usage.calls).toBe(0);
  });

  it("returns 'correct' via Jev on context-disambiguated win and skips LLM call", async () => {
    const { jev, calls } = fakeJev(() => ({
      is_guess: { type: "noul", noul: 0.95 },
      same: { type: "noul", noul: 0.92 },
    }));
    const chat = new ScriptedClient([]);
    const tc = sampleCase({
      id: "alex-win",
      target: {
        title: "Alexander the Great",
        category: "person",
        redirects: ["Alexander III of Macedon"],
        themes: ["ancient Greece / Macedon", "king / military conqueror"],
      },
      article: "alexander-the-great.md",
      history: [{ q: "Were they Greek?", a: "yes" }],
      input: "Alexander",
      expect: ["correct"],
    });

    const res = await runSingleSnapshot(tc, {
      chat,
      jev,
      model: "anthropic/claude-haiku-5.5",
      readArticle: () => article,
    });
    expect(res.verdict).toBe("correct");
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      target: "Alexander the Great",
      history: [{ turn: 1, question: "Were they Greek?", answer: "Yes" }],
      player_input: "Alexander",
    });
    expect(chat.requests).toHaveLength(0);
    expect(res.usage.calls).toBe(1);
  });

  it("falls through to LlmAnswerer for yes, no, and invalid_question", async () => {
    // 1. Non-winning guess (e.g. T1 "Alexander") -> falls through to LlmAnswerer -> "yes"
    {
      const { jev } = fakeJev(() => ({
        is_guess: { type: "noul", noul: 0.9 },
        same: { type: "noul", noul: 0.25 },
      }));
      const chat = new ScriptedClient([reply("Yes\nHis name is Alexander [L5].", undefined, 0.0005)]);
      const tc = sampleCase({
        target: { title: "Alexander the Great", category: "person" },
        article: "alexander-the-great.md",
        input: "Alexander",
        expect: ["yes"],
      });
      const res = await runSingleSnapshot(tc, { chat, jev, model: "anthropic/claude-haiku-5.5", readArticle: () => article });
      expect(res.verdict).toBe("yes");
      expect(res.ok).toBe(true);
      expect(chat.requests).toHaveLength(1);
      expect(chat.requests[0]!.messages[0]!.content).toContain("A question may also be shorthand");
      expect(res.usage.calls).toBe(2); // 1 Jev + 1 LLM
      expect(res.usage.cost).toBeCloseTo(0.00052, 6);
    }

    // 2. Question returning "no" with injected history
    {
      const { jev } = fakeJev(() => ({
        is_guess: { type: "noul", noul: 0.85 },
        same: { type: "noul", noul: 0.01 },
      }));
      const chat = new ScriptedClient([reply("No\nDifferent book [L5].")]);
      const tc = sampleCase({
        history: [{ q: "Book", a: "yes" }],
        input: "Wind in the willows",
        expect: ["no"],
      });
      const res = await runSingleSnapshot(tc, { chat, jev, model: "anthropic/claude-haiku-5.5", readArticle: () => article });
      expect(res.verdict).toBe("no");
      expect(res.ok).toBe(true);
      expect(chat.requests).toHaveLength(1);
      expect(chat.requests[0]!.messages.map((m) => [m.role, m.content])).toEqual([
        ["system", expect.stringContaining("A question may also be shorthand")],
        ["user", "Book"],
        ["assistant", "Yes"],
        ["user", "Wind in the willows"],
      ]);
    }

    // 3. Invalid question returning "invalid_question"
    {
      const { jev } = fakeJev(() => ({
        is_guess: { type: "noul", noul: 0.02 },
        same: { type: "noul", noul: 0.01 },
      }));
      const chat = new ScriptedClient([reply("Invalid question\nOpen-ended question, not yes/no.")]);
      const tc = sampleCase({
        input: "What year was it published?",
        expect: ["invalid_question"],
      });
      const res = await runSingleSnapshot(tc, { chat, jev, model: "anthropic/claude-haiku-5.5", readArticle: () => article });
      expect(res.verdict).toBe("invalid_question");
      expect(res.ok).toBe(true);
    }
  });

  it("includes Jev probabilities in reason when an expected 'correct' case falls through", async () => {
    const { jev } = fakeJev(() => ({
      is_guess: { type: "noul", noul: 0.88 },
      same: { type: "noul", noul: 0.62 },
    }));
    const chat = new ScriptedClient([reply("Yes\nMisspelling of The Hobbit [L5].")]);
    const tc = sampleCase({ input: "hobit", expect: ["correct"] });
    const res = await runSingleSnapshot(tc, { chat, jev, model: "anthropic/claude-haiku-5.5", readArticle: () => article });
    expect(res.ok).toBe(false);
    expect(res.verdict).toBe("yes");
    expect(res.reason).toBe("[jev is_guess=0.88, same=0.62] Misspelling of The Hobbit [L5].");
  });
});

describe("runWithMajorityRetry", () => {
  const scripted = (outcomes: boolean[]) => {
    let i = 0;
    return async () => {
      const ok = outcomes[i++];
      if (ok === undefined) throw new Error("unexpected extra attempt");
      return { ok, idx: i };
    };
  };

  it("returns immediately on first-try pass (1 call)", async () => {
    const res = await runWithMajorityRetry(scripted([true]));
    expect(res.ok).toBe(true);
    expect(res.attempts).toBe(1);
    expect(res.final).toEqual({ ok: true, idx: 1 });
  });

  it("passes on fail -> pass -> pass (2/3 majority)", async () => {
    const res = await runWithMajorityRetry(scripted([false, true, true]));
    expect(res.ok).toBe(true);
    expect(res.attempts).toBe(3);
    expect(res.final).toEqual({ ok: true, idx: 3 });
  });

  it("early-stops on fail -> fail (2 calls)", async () => {
    const res = await runWithMajorityRetry(scripted([false, false]));
    expect(res.ok).toBe(false);
    expect(res.attempts).toBe(2);
    expect(res.final).toEqual({ ok: false, idx: 2 });
  });

  it("fails on fail -> pass -> fail (1/3)", async () => {
    const res = await runWithMajorityRetry(scripted([false, true, false]));
    expect(res.ok).toBe(false);
    expect(res.attempts).toBe(3);
    expect(res.final).toEqual({ ok: false, idx: 3 });
  });

  it("runs only 1 attempt when retry is disabled", async () => {
    const res = await runWithMajorityRetry(scripted([false]), false);
    expect(res.ok).toBe(false);
    expect(res.attempts).toBe(1);
    expect(res.final).toEqual({ ok: false, idx: 1 });
  });
});

describe("CLI helpers", () => {
  it("requireEvalEnv fails fast when OPENROUTER_API_KEY or JEV_API_KEY is missing", () => {
    expect(() => requireEvalEnv({})).toThrow(/OPENROUTER_API_KEY.*JEV_API_KEY/);
    expect(() => requireEvalEnv({ OPENROUTER_API_KEY: "k" })).toThrow(/JEV_API_KEY/);
    expect(() => requireEvalEnv({ JEV_API_KEY: "k" })).toThrow(/OPENROUTER_API_KEY/);
    expect(requireEvalEnv({ OPENROUTER_API_KEY: "or", JEV_API_KEY: "jv" })).toEqual({ openRouterKey: "or", jevKey: "jv" });
  });

  it("filterSnapshots matches ids case-insensitively", () => {
    const cases = [sampleCase({ id: "hobbit-t01-bare-word" }), sampleCase({ id: "alex-t13-shorthand-win" })];
    expect(filterSnapshots(cases)).toHaveLength(2);
    expect(filterSnapshots(cases, "HOBBIT").map((c) => c.id)).toEqual(["hobbit-t01-bare-word"]);
    expect(filterSnapshots(cases, "missing")).toEqual([]);
  });

  it("main handles --help with or without leading pnpm '--' separator without requiring API keys", async () => {
    const logged: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => logged.push(args.join(" "));
    try {
      await main(["--help"]);
      await main(["--", "--help"]);
    } finally {
      console.log = orig;
    }
    expect(logged).toHaveLength(2);
    expect(logged[0]).toContain("usage: pnpm eval");
    expect(logged[1]).toContain("--no-retry");
  });
});
