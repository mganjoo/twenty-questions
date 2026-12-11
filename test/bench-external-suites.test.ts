import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compareRuns, formatComparison } from "../src/bench/compare";
import { extractWikiTitleFromUrl, parseCsv, parseImportArgs, runImport } from "../src/bench/import";
import { runJobs } from "../src/bench/runner";
import { assertExternalScope, resolveBenchStore, writeJson } from "../src/bench/store";
import { describeSample, stratify } from "../src/bench/stratify";
import { parseUploadArgs } from "../src/bench/upload";
import { answererSystem } from "../src/engine/answerer";
import { play } from "../src/engine/game";
import { LlmGuesser, guesserSystem, handoffBrief, openingMessage, remainingNote } from "../src/engine/guesser";
import { MAX_TURNS, combinedScore, penalizedTurns } from "../src/engine/rules";
import { leaderboard } from "../src/engine/scoring";
import { emptyUsage, type GameResult, type Target } from "../src/engine/types";
import { fetchArticle, resolveTitlesBatch } from "../src/engine/wiki";
import { ScriptedClient, reply, toolCall } from "./helpers";

const temps: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tq-ext-suite-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("external suite isolation", () => {
  it("resolves isolated targets, articles, results, and reports outside protected dirs", () => {
    const tmp = makeTmpDir();
    const targetsFile = join(tmp, "targets.json");
    const store = resolveBenchStore({ targetsFile });
    expect(store.isExternal).toBe(true);
    const t = { id: "moon", title: "Moon", category: "thing", redirects: [], private: false };
    store.saveTargets([t]);
    expect(store.loadTargets()).toEqual([t]);
    expect(store.articlePath(t)).toBe(join(tmp, "articles", "moon.md"));
    expect(store.resultPath(t, "pilot-1", "g1")).toBe(join(tmp, "results", "pilot-1", "g1.json"));
    expect(store.runMetaPath("pilot-1")).toBe(join(tmp, "results", "pilot-1.meta.json"));
    expect(store.reportDir("pilot-1")).toBe(join(tmp, "reports", "pilot-1"));
  });

  it("rejects path traversal and protected directories", () => {
    expect(() => resolveBenchStore({ suite: "../private" })).toThrow(/invalid suite/);
    expect(() => assertExternalScope(["private/targets.json"])).toThrow(/protected directory/);
    expect(() => assertExternalScope(["benchmark/targets.json"])).toThrow(/protected directory/);
    expect(() => assertExternalScope(["results/season-4/foo"])).toThrow(/protected directory/);
    expect(() => assertExternalScope(["web/public/data/foo"])).toThrow(/protected directory/);
  });

  it("forbids uploading external suites to D1", () => {
    expect(() => parseUploadArgs(["--run", "pilot", "--suite", "deep20"])).toThrow(/cannot be uploaded/);
    expect(() => parseUploadArgs(["--run", "pilot", "--targets-file", "/tmp/t.json"])).toThrow(/cannot be uploaded/);
  });
});

describe("flexible categories and --no-reveal-category", () => {
  it("stratifies arbitrary and empty categories while preserving core order", () => {
    const items: Array<Pick<Target, "id" | "category" | "tier">> = [
      { id: "a1", category: "animal" },
      { id: "a2", category: "animal" },
      { id: "t1", category: "thing" },
      { id: "t2", category: "thing" },
      { id: "u1", category: "" },
      { id: "u2", category: "" },
    ];
    const picked = stratify(items, 3);
    expect(picked.map((x) => x.category)).toEqual(["animal", "", "thing"]);
    const desc = describeSample(picked);
    expect(desc[0]).toContain("-/no tier 1");
    expect(desc.some((l) => l.includes("u1") && l.includes("-"))).toBe(true);
  });

  it("omits empty category from answererSystem", () => {
    expect(answererSystem({ title: "Moon", category: "thing" }, 50)).toContain("Moon  (category: thing)");
    const noCat = answererSystem({ title: "Moon", category: "" }, 50);
    expect(noCat).toContain("  Moon\n");
    expect(noCat).not.toContain("(category:");
  });

  it("hides category when revealCategory is false or target category is empty", async () => {
    const seenInputs: string[] = [];
    const guesser = {
      async next(input: string) {
        seenInputs.push(input);
        return { kind: "guess" as const, text: "Moon" };
      },
    };
    const answerer = {
      async answer() {
        return { answer: "yes" as const, reason: "", rejectedReplies: [], commands: [], cited: [], citedUnseen: [] };
      },
      noteWrongGuess() {},
    };
    const judge = {
      async judge() {
        return { correct: true, method: "alias" as const };
      },
    };

    const hidden = await play({
      id: "g1",
      target: { id: "moon", title: "Moon", category: "thing" },
      guesser,
      answerer,
      judge,
      guesserModel: "m/g",
      answererModel: "m/a",
      revealCategory: false,
    });
    expect(hidden.revealCategory).toBe(false);
    expect(seenInputs[0]).toBe("I'm thinking of something. Start asking. You have 20 turns.");

    const emptyCat = await play({
      id: "g2",
      target: { id: "moon", title: "Moon", category: "" },
      guesser,
      answerer,
      judge,
      guesserModel: "m/g",
      answererModel: "m/a",
      revealCategory: true,
    });
    expect(emptyCat.revealCategory).toBe(false);
    expect(seenInputs[1]).toBe("I'm thinking of something. Start asking. You have 20 turns.");
  });
});

describe("optional maxTurns and run consistency", () => {
  it("scales penalizedTurns with maxTurns and clamps combinedScore >= 0", () => {
    expect(penalizedTurns("lost", 40, 40)).toBe(41);
    expect(penalizedTurns("forfeit", 5, 40)).toBe(41);
    expect(penalizedTurns("won", 25, 40)).toBe(25);
    expect(combinedScore(true, 60)).toBe(0);
    expect(combinedScore(true, 40)).toBeCloseTo(0.3);
  });

  it("propagates custom maxTurns through guesserSystem, play, leaderboard, and compareRuns", async () => {
    expect(guesserSystem(40)).toContain("at most 40 turns");
    expect(openingMessage("thing", 40)).toBe("I'm thinking of something in the category: thing. Start asking. You have 40 turns.");
    expect(remainingNote(39, 40)).toContain("1 turn left");
    expect(handoffBrief("thing", [], 40)).toContain("40 turns");

    const client = new ScriptedClient([reply(null, [toolCall("make_guess", { guess: "Moon" })])]);
    const llmGuesser = new LlmGuesser(client, "m", undefined, undefined, 40);
    expect(llmGuesser.messages[0]!.content).toContain("at most 40 turns");

    let turnCount = 0;
    const winOn25 = await play({
      id: "g-25",
      target: { id: "moon", title: "Moon", category: "thing" },
      guesser: {
        async next() {
          turnCount++;
          return turnCount === 25 ? { kind: "guess", text: "Moon" } : { kind: "question", text: "Is it big?" };
        },
      },
      answerer: {
        async answer() {
          return { answer: "yes", reason: "ok", rejectedReplies: [], commands: [], cited: [], citedUnseen: [] };
        },
        noteWrongGuess() {},
      },
      judge: {
        async judge() {
          return { correct: true, method: "alias" };
        },
      },
      guesserModel: "m/winner",
      answererModel: "m/a",
      revealCategory: true,
      maxTurns: 40,
    });
    expect(winOn25.outcome).toBe("won");
    expect(winOn25.turnsUsed).toBe(25);
    expect(winOn25.maxTurns).toBe(40);

    const lossOn40: GameResult = {
      ...winOn25,
      id: "g-40",
      guesser: "m/loser",
      outcome: "lost",
      turnsUsed: 40,
    };
    const rows = leaderboard([lossOn40, winOn25]);
    expect(rows[0]!.guesser).toBe("m/winner");
    expect(rows[0]!.avgTurns).toBe(25);
    expect(rows[1]!.guesser).toBe("m/loser");
    expect(rows[1]!.avgTurns).toBe(41);

    const base20: GameResult = { ...winOn25, maxTurns: undefined, turnsUsed: 12 };
    const cmp = compareRuns([base20], [winOn25]);
    expect(cmp.warnings?.[0]).toContain("maxTurns differs");
    expect(formatComparison(cmp, { base: "b20", alt: "a40" }).join("\n")).toContain("warning: maxTurns differs");
  });

  it("blocks resuming a run with mismatched maxTurns or revealCategory", async () => {
    const tmp = makeTmpDir();
    const store = resolveBenchStore({ targetsFile: join(tmp, "targets.json") });
    const target = { id: "moon", title: "Moon", category: "thing", redirects: [], private: false };
    writeJson(store.runMetaPath("pilot"), { run: "pilot", maxTurns: 40, revealCategory: true, answerer: "a" });
    const dummyChat = new ScriptedClient([]);
    const dummyJev = { judge: async () => ({ probability: 1, usage: emptyUsage() }) } as any;

    await expect(
      runJobs({
        run: "pilot",
        jobs: [{ target, guesser: "m/g", trial: 1 }],
        budget: 1,
        concurrency: 1,
        chat: dummyChat,
        jev: dummyJev,
        maxTurns: MAX_TURNS,
        resultPath: (t, r, id) => store.resultPath(t, r, id),
        runMetaPath: store.runMetaPath("pilot"),
      }),
    ).rejects.toThrow(/already uses maxTurns=40/);
  });
});

describe("Wikipedia batch resolver and importer", () => {
  it("batches >50 titles and classifies exact, redirected, disambiguation, non-mainspace, and missing", async () => {
    const calls: string[] = [];
    const fetchFn = (async (url: string) => {
      calls.push(url);
      const u = new URL(url);
      const titles = (u.searchParams.get("titles") ?? "").split("|");
      const pages = titles.map((t) => {
        if (t === "MissingX") return { title: t, missing: true };
        if (t === "Talk:Foo") return { title: t, ns: 1 };
        if (t === "Kiwi") return { title: "Kiwi", ns: 0, pageprops: { disambiguation: "" }, description: "Topics referred to by the same term" };
        if (t === "Bike pump") return { title: "Bicycle pump", ns: 0, description: "Type of air pump" };
        return { title: t, ns: 0, description: "Article" };
      });
      const redirects = titles.includes("Bike pump") ? [{ from: "Bike pump", to: "Bicycle pump" }] : [];
      return { ok: true, json: async () => ({ query: { redirects, pages } }) } as Response;
    }) as typeof fetch;

    const batch = Array.from({ length: 52 }, (_, i) => `Item_${i}`);
    batch[0] = "Bike pump";
    batch[1] = "Kiwi";
    batch[2] = "Talk:Foo";
    batch[3] = "MissingX";

    const res = await resolveTitlesBatch(batch, fetchFn);
    expect(calls).toHaveLength(2);
    expect(res[0]).toMatchObject({ input: "Bike pump", resolvedTitle: "Bicycle pump", status: "redirected" });
    expect(res[1]).toMatchObject({ input: "Kiwi", status: "disambiguation" });
    expect(res[2]).toMatchObject({ input: "Talk:Foo", status: "non_mainspace", ns: 1 });
    expect(res[3]).toMatchObject({ input: "MissingX", status: "missing" });
    expect(res[51]).toMatchObject({ input: "Item_51", resolvedTitle: "Item_51", status: "exact" });
  });

  it("rejects disambiguation pages in fetchArticle when rejectDisambiguation is true", async () => {
    const fetchFn = (async () =>
      ({
        ok: true,
        json: async () => ({
          query: {
            pages: [{ title: "Kiwi", ns: 0, pageprops: { disambiguation: "" }, revisions: [{ revid: 1 }], extract: "Kiwi may refer to:" }],
          },
        }),
      }) as Response) as typeof fetch;
    await expect(fetchArticle("Kiwi", fetchFn, { rejectDisambiguation: true })).rejects.toThrow(/disambiguation page/);
    await expect(fetchArticle("Kiwi", fetchFn)).resolves.toMatchObject({ title: "Kiwi" });
  });

  it("parses CSV, extracts Wikipedia URLs, applies overrides, splits aliases, and blocks unresolved unless --allow-partial", async () => {
    expect(extractWikiTitleFromUrl("https://en.wikipedia.org/wiki/Garfield_(character)")).toBe("Garfield (character)");
    expect(parseCsv('title,category\n"Einstein, Albert",person\n"Bike ""pump""",thing\n')).toEqual([
      ["title", "category"],
      ["Einstein, Albert", "person"],
      ['Bike "pump"', "thing"],
    ]);

    const tmp = makeTmpDir();
    const inputPath = join(tmp, "subjects.json");
    const overridesPath = join(tmp, "overrides.json");
    const outPath = join(tmp, "targets.json");
    const reportPath = join(tmp, "import-report.json");

    writeFileSync(
      inputPath,
      JSON.stringify([
        { canonical_name: "Garfield", entity_type: "fictional_character", reference_url: "https://en.wikipedia.org/wiki/Garfield_(character)" },
        { canonical_name: "Kiwi | Kiwi bird", entity_type: "animal" },
        { canonical_name: "DropMe", entity_type: "thing" },
        { canonical_name: "MissingOne", entity_type: "thing" },
      ]),
    );
    writeFileSync(
      overridesPath,
      JSON.stringify({
        Kiwi: { title: "Kiwi (bird)", category: "animal" },
        DropMe: { title: null, note: "excluded" },
      }),
    );

    const fetchFn = (async (url: string) => {
      const u = new URL(url);
      if (u.searchParams.get("generator") === "prefixsearch") {
        return { ok: true, json: async () => ({ query: { pages: [{ index: 1, title: "Suggestion", description: "desc" }] } }) } as Response;
      }
      const titles = (u.searchParams.get("titles") ?? "").split("|");
      const pages = titles.map((t) => (t === "MissingOne" ? { title: t, missing: true } : { title: t, ns: 0, description: "ok" }));
      return { ok: true, json: async () => ({ query: { pages } }) } as Response;
    }) as typeof fetch;

    const baseOpts = parseImportArgs([
      "--input",
      inputPath,
      "--out",
      outPath,
      "--report",
      reportPath,
      "--overrides",
      overridesPath,
      "--alias-sep",
      "|",
    ]);

    await expect(runImport(baseOpts, { fetchFn, log: () => {} })).rejects.toThrow(/import blocked: 1 unresolved/);
    expect(existsSync(outPath)).toBe(false);
    expect(existsSync(reportPath)).toBe(true);

    const res = await runImport({ ...baseOpts, allowPartial: true }, { fetchFn, log: () => {} });
    expect(res.targets).toHaveLength(2);
    expect(res.targets[0]).toMatchObject({ id: "garfield-character", title: "Garfield (character)", category: "fictional_character" });
    expect(res.targets[1]).toMatchObject({ id: "kiwi-bird", title: "Kiwi (bird)", category: "animal" });
    expect(res.targets[1]!.redirects).toContain("Kiwi bird");
    expect(res.report.counts.skipped).toBe(1);
    const saved = JSON.parse(readFileSync(outPath, "utf8")) as Target[];
    expect(saved).toHaveLength(2);
  });
});
