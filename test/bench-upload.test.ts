import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_BATCH_BYTES,
  DEFAULT_MAX_BATCH_STATEMENTS,
  LOCAL_D1_ID,
  MIGRATION_PATH,
  REMOTE_D1_NAME,
  type D1BatchStatement,
  type D1Executor,
  buildBenchRow,
  buildInsertStatement,
  chunkBatch,
  loadTargetTiers,
  loadUploadGames,
  parseD1DatabaseUuid,
  parseMigrationStatements,
  parseUploadArgs,
  sqlLiteral,
  uploadRun,
} from "../src/bench/upload";
import type { JevClient } from "../src/engine/jev";
import { emptyUsage, type GameEvent, type GameResult } from "../src/engine/types";
import { Caps } from "../src/relay/caps";
import { handleApi, type GamesApi } from "../src/relay/handler";
import { D1Archive } from "../src/server/archive";
import { LocalD1 } from "./helpers";

const tempDirs: string[] = [];
function makeTmpDir() {
  const dir = mkdtempSync(join(tmpdir(), "tq-bench-upload-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeGame(o: {
  id?: string;
  guesser: string;
  effort?: "low" | "medium" | "high";
  targetId: string;
  targetTitle?: string;
  category?: GameResult["target"]["category"];
  outcome: GameResult["outcome"];
  turnsUsed?: number;
  events?: GameEvent[];
  guesserCost?: number;
  answererCost?: number;
  judgeCost?: number;
  durationMs?: number;
  startedAt?: string;
}): GameResult {
  const slug = o.guesser.replace("/", "-");
  return {
    id: o.id ?? `${slug}${o.effort ? `--${o.effort}` : ""}__${o.targetId}__t1`,
    target: {
      id: o.targetId,
      title: o.targetTitle ?? o.targetId[0]!.toUpperCase() + o.targetId.slice(1),
      category: o.category ?? "place",
      revid: 101,
    },
    guesser: o.guesser,
    ...(o.effort ? { guesserEffort: o.effort } : {}),
    answerer: "anthropic/claude-haiku-5.5",
    revealCategory: true,
    outcome: o.outcome,
    ...(o.outcome === "forfeit" ? { forfeitBy: "guesser" as const } : {}),
    ...(o.outcome === "error" ? { reason: "upstream timeout" } : {}),
    turnsUsed: o.turnsUsed ?? o.events?.length ?? 10,
    events: o.events ?? [],
    usage: {
      guesser: { ...emptyUsage(), calls: 3, cost: o.guesserCost ?? 0.01 },
      answerer: { ...emptyUsage(), calls: 3, cost: o.answererCost ?? 0.02 },
      judge: { ...emptyUsage(), calls: 1, cost: o.judgeCost ?? 0.001 },
    },
    durationMs: o.durationMs ?? 12_345.6,
    startedAt: o.startedAt ?? "2026-12-01T12:00:00Z",
  };
}

function executeInLocalD1(db: LocalD1, statements: readonly D1BatchStatement[]): void {
  for (const stmt of statements) {
    const prepared = db.sqlite.prepare(stmt.sql);
    if (stmt.params?.length) prepared.run(...stmt.params);
    else prepared.run();
  }
}

function localExecutor(db: LocalD1, calls: Array<{ dbId: string; count: number; local: boolean }> = []): D1Executor {
  return {
    resolveRemoteDbId(name) {
      return `uuid-for-${name}`;
    },
    runBatch(dbId, statements, opts) {
      calls.push({ dbId, count: statements.length, local: opts.local });
      executeInLocalD1(db, statements);
    },
  };
}

describe("parseUploadArgs", () => {
  it("parses required --run and optional flags with defaults", () => {
    expect(parseUploadArgs(["--run", "full-1"])).toEqual({
      run: "full-1",
      season: "season-3",
      local: false,
      isPublic: false,
    });
    expect(parseUploadArgs(["--", "--run", "pilot", "--season", "season-1", "--local", "--public", "--persist-to", "/tmp/st"])).toEqual({
      run: "pilot",
      season: "season-1",
      local: true,
      isPublic: true,
      persistTo: "/tmp/st",
    });
  });

  it("rejects missing or empty --run and empty --season", () => {
    expect(() => parseUploadArgs([])).toThrow(/--run is required/);
    expect(() => parseUploadArgs(["--run", "   "])).toThrow(/--run is required/);
    expect(() => parseUploadArgs(["--run", "pilot", "--season", ""])).toThrow(/--season/);
  });
});

describe("row building and tier lookup", () => {
  it("builds a bench_games row with target tier lookup and compact result_json", () => {
    const dir = makeTmpDir();
    const targetsFile = join(dir, "targets.json");
    writeFileSync(
      targetsFile,
      JSON.stringify([
        { id: "paris", title: "Paris", category: "place", tier: "easy" },
        { id: "zheng-he", title: "Zheng He", category: "person" },
      ]),
    );
    const tiers = loadTargetTiers(targetsFile);
    expect(tiers.get("paris")).toBe("easy");
    expect(tiers.get("zheng-he")).toBeNull();
    expect(loadTargetTiers(join(dir, "missing.json")).size).toBe(0);

    const g1 = makeGame({ guesser: "a/one", effort: "high", targetId: "paris", outcome: "won", turnsUsed: 7 });
    const row1 = buildBenchRow("season-3", "full-1", g1, tiers);
    expect(row1).toEqual({
      season: "season-3",
      run: "full-1",
      id: g1.id,
      started_at: "2026-12-01T12:00:00Z",
      target_id: "paris",
      target_title: "Paris",
      target_category: "place",
      target_tier: "easy",
      guesser: "a/one",
      guesser_effort: "high",
      answerer: "anthropic/claude-haiku-5.5",
      outcome: "won",
      turns_used: 7,
      guesser_cost_usd: 0.01,
      answerer_cost_usd: 0.02,
      judge_cost_usd: 0.001,
      duration_ms: 12346,
      result_json: JSON.stringify(g1),
    });

    const g2 = makeGame({ guesser: "b/two", targetId: "unknown-target", outcome: "lost" });
    const row2 = buildBenchRow("season-1", "pilot", g2, tiers);
    expect(row2.target_tier).toBeNull();
    expect(row2.guesser_effort).toBeNull();
  });
});

describe("SQL escaping and round-trip integrity", () => {
  it("safely escapes quotes, newlines, backslashes, unicode, NUL bytes, and injection strings", () => {
    const db = new LocalD1();
    const cases = [
      "O'Brien's ''Café''",
      'He said "hello"\nand\r\nthen \\left\\',
      "🐯 Zheng He (鄭和) — naïve résumé 日本語",
      "'; DROP TABLE bench_games; --",
      "before\0after\0'end'",
      "",
    ];
    for (const s of cases) {
      const got = db.sqlite.prepare(`SELECT ${sqlLiteral(s)} AS v`).get() as { v: string };
      expect(got.v).toBe(s);
    }
    expect(sqlLiteral(null)).toBe("NULL");
    expect(sqlLiteral(42)).toBe("42");
    expect(sqlLiteral(0.0125)).toBe("0.0125");
    expect(() => sqlLiteral(Number.NaN)).toThrow();
    expect(() => sqlLiteral(Number.POSITIVE_INFINITY)).toThrow();
  });

  it("round-trips a full GameResult with quotes, newlines, and unicode through SQLite", async () => {
    const db = new LocalD1();
    const archive = new D1Archive(db, "test");
    const trickyEvents: GameEvent[] = [
      {
        type: "question",
        turn: 1,
        question: "Is it O'Brien's \"Café\" in Montréal 🇨🇦?",
        answer: "yes",
        reason: "Line 1 says 'yes'\nLine 2 has \\backslash\\ and 鄭和 [L1-L2].",
        rejectedReplies: ["Maybe's\nnot allowed"],
        commands: [{ command: "grep -n \"O'Brien\" /article.md", output: "1:O'Brien's Café\n2:Montréal 🇨🇦" }],
        cited: [1, 2],
        citedUnseen: [],
        guesserReasoning: "Let's check 'French' places\r\n— maybe café?",
      },
      { type: "guess", turn: 2, guess: "O'Brien's Café", correct: true, method: "jev", probability: 0.96, guesserReasoning: "Confident!" },
    ];
    const g = makeGame({
      id: "model__o'brien__t1",
      guesser: "anthropic/claude-opus-5.5",
      effort: "high",
      targetId: "o'brien",
      targetTitle: "O'Brien's \"Café\" (鄭和) 🐯",
      category: "food",
      outcome: "won",
      turnsUsed: 2,
      events: trickyEvents,
    });
    const migration = readFileSync(MIGRATION_PATH, "utf8");
    executeInLocalD1(db, parseMigrationStatements(migration));
    const stmt = buildInsertStatement(buildBenchRow("season-3", "full-1", g, new Map([["o'brien", "hard"]])));
    // Bound result_json keeps the SQL text tiny regardless of transcript size.
    expect(Buffer.byteLength(stmt.sql, "utf8")).toBeLessThan(1000);
    executeInLocalD1(db, [stmt]);

    const loaded = await archive.benchGame("season-3", "full-1", g.id);
    expect(loaded).toEqual(g);
  });
});

describe("chunkBatch", () => {
  it("splits statements so no chunk exceeds maxBytes or maxStatements (including multi-byte UTF-8)", () => {
    const stmts: D1BatchStatement[] = Array.from({ length: 12 }, (_, i) => ({
      sql: `INSERT INTO t VALUES (${i}, ?);`,
      // 30 emojis = 120 UTF-8 bytes (60 UTF-16 code units).
      params: [`${"🐯".repeat(30)}-${i}`],
    }));
    const maxBytes = 420;
    const maxStatements = 3;
    const chunks = chunkBatch(stmts, { maxBytes, maxStatements });
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.flat()).toEqual(stmts);
    for (const chunk of chunks) {
      expect(chunk.length).toBeGreaterThan(0);
      expect(chunk.length).toBeLessThanOrEqual(maxStatements);
      expect(Buffer.byteLength(JSON.stringify(chunk), "utf8")).toBeLessThanOrEqual(maxBytes);
    }
  });

  it("handles empty input and single large statements cleanly", () => {
    expect(chunkBatch([])).toEqual([]);
    const huge: D1BatchStatement = { sql: "INSERT INTO t VALUES (?);", params: ["a".repeat(500)] };
    const small: D1BatchStatement = { sql: "INSERT INTO t VALUES (?);", params: ["b"] };
    const chunks = chunkBatch([small, huge, small], { maxBytes: 200, maxSingleStatementBytes: 1000 });
    expect(chunks).toEqual([[small], [huge], [small]]);
    expect(() => chunkBatch([huge], { maxBytes: 200, maxSingleStatementBytes: 300 })).toThrow(/exceeds limit/);
  });

  it("chunks 700 realistic ~21 KB games well within default limits", () => {
    const payload = "x".repeat(21_000);
    const stmts: D1BatchStatement[] = Array.from({ length: 700 }, (_, i) => ({
      sql: `INSERT OR REPLACE INTO bench_games VALUES ('season-3', 'full-1', 'g-${i}', ?);`,
      params: [payload],
    }));
    const chunks = chunkBatch(stmts);
    expect(chunks.flat().length).toBe(700);
    expect(chunks.length).toBeGreaterThan(25);
    expect(chunks.length).toBeLessThan(60);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(DEFAULT_MAX_BATCH_STATEMENTS);
      expect(Buffer.byteLength(JSON.stringify(chunk), "utf8")).toBeLessThanOrEqual(DEFAULT_MAX_BATCH_BYTES);
    }
  });
});

describe("parseD1DatabaseUuid", () => {
  it("extracts the matching database UUID from noisy cf CLI stdout", () => {
    const stdout = [
      "🍊 cf v1.0.0-rc.6",
      "Loading...",
      JSON.stringify([
        { name: "twenty-questions-games-preview", uuid: "11111111-1111-1111-1111-111111111111" },
        { name: REMOTE_D1_NAME, uuid: "22222222-2222-2222-2222-222222222222" },
      ]),
    ].join("\n");
    expect(parseD1DatabaseUuid(stdout, REMOTE_D1_NAME)).toBe("22222222-2222-2222-2222-222222222222");
    expect(() => parseD1DatabaseUuid(stdout, "nonexistent")).toThrow(/not found/);
    expect(() => parseD1DatabaseUuid("no json here", REMOTE_D1_NAME)).toThrow(/Could not parse/);
  });
});

describe("uploadRun", () => {
  it("creates table first, uploads idempotently, skips non-game JSON, and routes local vs remote", async () => {
    const dir = makeTmpDir();
    const resultsDir = join(dir, "run");
    mkdirSync(resultsDir, { recursive: true });
    const g1 = makeGame({ guesser: "a/one", effort: "high", targetId: "paris", outcome: "won", turnsUsed: 6 });
    const g2 = makeGame({ guesser: "b/two", targetId: "tokyo", outcome: "lost", turnsUsed: 20 });
    writeFileSync(join(resultsDir, `${g1.id}.json`), JSON.stringify(g1));
    writeFileSync(join(resultsDir, `${g2.id}.json`), JSON.stringify(g2));
    writeFileSync(join(resultsDir, "pilot-accuracy-detail.json"), JSON.stringify([{ agrees: true }]));
    const targetsFile = join(dir, "targets.json");
    writeFileSync(targetsFile, JSON.stringify([{ id: "paris", tier: "easy" }, { id: "tokyo", tier: "hard" }]));

    const db = new LocalD1();
    const calls: Array<{ dbId: string; count: number; local: boolean }> = [];
    const logs: string[] = [];
    const summary1 = uploadRun(
      { run: "pilot", season: "season-1", local: true, isPublic: true },
      { resultsDir, targetsFile, executor: localExecutor(db, calls), log: (m) => logs.push(m) },
    );
    expect(summary1).toEqual({
      season: "season-1",
      run: "pilot",
      games: 2,
      batches: 1,
      skipped: ["pilot-accuracy-detail.json"],
      dbId: LOCAL_D1_ID,
    });
    expect(calls).toEqual([
      { dbId: LOCAL_D1_ID, count: 1, local: true }, // CREATE TABLE IF NOT EXISTS
      { dbId: LOCAL_D1_ID, count: 2, local: true }, // INSERT OR REPLACE batch
    ]);

    // Re-uploading an updated game replaces in place without duplicating rows.
    const g1Updated = { ...g1, turnsUsed: 5 };
    writeFileSync(join(resultsDir, `${g1.id}.json`), JSON.stringify(g1Updated));
    const remoteCalls: Array<{ dbId: string; count: number; local: boolean }> = [];
    const summary2 = uploadRun(
      { run: "pilot", season: "season-1", local: false, isPublic: true },
      { resultsDir, targetsFile, executor: localExecutor(db, remoteCalls), log: () => {} },
    );
    expect(summary2.dbId).toBe(`uuid-for-${REMOTE_D1_NAME}`);
    expect(remoteCalls[0]!.local).toBe(false);

    const archive = new D1Archive(db, "test");
    expect(await archive.benchRuns()).toEqual([{ season: "season-1", run: "pilot", games: 2 }]);
    expect((await archive.benchGame("season-1", "pilot", g1.id))?.turnsUsed).toBe(5);
  });

  it("rejects missing dirs, empty dirs, and corrupt JSON files", () => {
    const dir = makeTmpDir();
    expect(() => loadUploadGames(join(dir, "nope"))).toThrow(/not found/);
    const empty = join(dir, "empty");
    mkdirSync(empty);
    expect(() => uploadRun({ run: "x", season: "s", local: true, isPublic: true }, { resultsDir: empty, executor: localExecutor(new LocalD1()) })).toThrow(
      /No game JSON/,
    );
    writeFileSync(join(empty, "bad.json"), "{broken");
    expect(() => loadUploadGames(empty)).toThrow(/Invalid JSON/);
  });
});

describe("D1Archive bench queries, isolation, and /api/debug/bench/* API", () => {
  async function seedBench() {
    const db = new LocalD1();
    const archive = new D1Archive(db, "v1");
    // Warm up schema via D1Archive.SCHEMA (verifies migration 0005 is included in SCHEMA).
    expect(await archive.benchRuns()).toEqual([]);

    const tiers = new Map<string, string | null>([
      ["paris", "easy"],
      ["tokyo", "hard"],
      ["tiger", "medium"],
    ]);
    const s3Games = [
      makeGame({
        guesser: "a/one",
        effort: "high",
        targetId: "paris",
        category: "place",
        outcome: "won",
        turnsUsed: 6,
        guesserCost: 0.01,
        answererCost: 0.02,
        judgeCost: 0.001,
      }),
      makeGame({
        guesser: "a/one",
        effort: "low",
        targetId: "paris",
        category: "place",
        outcome: "lost",
        turnsUsed: 20,
        guesserCost: 0.005,
        answererCost: 0.02,
        judgeCost: 0.001,
      }),
      makeGame({
        guesser: "a/one",
        effort: "high",
        targetId: "tokyo",
        category: "place",
        outcome: "forfeit",
        turnsUsed: 4,
        guesserCost: 0.01,
        answererCost: 0.01,
        judgeCost: 0,
      }),
      makeGame({
        guesser: "b/two",
        targetId: "tokyo",
        category: "place",
        outcome: "error",
        turnsUsed: 1,
      }),
      makeGame({
        guesser: "b/two",
        targetId: "tiger",
        category: "animal",
        outcome: "won",
        turnsUsed: 9,
        guesserCost: 0.03,
        answererCost: 0.02,
        judgeCost: 0.002,
      }),
    ];
    const s1Game = makeGame({ guesser: "b/two", targetId: "tiger", category: "animal", outcome: "won", turnsUsed: 11 });

    executeInLocalD1(
      db,
      [
        ...s3Games.map((g) => buildInsertStatement(buildBenchRow("season-3", "full-1", g, tiers))),
        buildInsertStatement(buildBenchRow("season-1", "pilot", s1Game, tiers)),
      ],
    );
    return { db, archive, s3Games, s1Game };
  }

  it("keeps bench_games completely isolated from public/site stats and debug site-game queries", async () => {
    const { archive, s3Games } = await seedBench();
    expect(await archive.stats("Paris")).toEqual({ played: 0, stumped: 0, lastId: null, lastStumpedId: null });
    expect(await archive.siteStats()).toEqual({ played: 0, stumped: 0, avgTurnsOnWins: null, guessers: [], answerers: [] });
    expect(await archive.stumped()).toEqual({ games: [], more: false });
    expect(await archive.findGames()).toEqual([]);
    expect(await archive.things()).toEqual([]);
    expect(await archive.result(s3Games[0]!.id)).toBeNull();
    expect(await archive.game(s3Games[0]!.id)).toBeNull();
  });

  it("queries runs, filtered lightweight games with summaries, and full GameResult", async () => {
    const { archive, s3Games } = await seedBench();

    expect(await archive.benchRuns()).toEqual([
      { season: "season-3", run: "full-1", games: 5 },
      { season: "season-1", run: "pilot", games: 1 },
    ]);

    const all = await archive.benchGames({ season: "season-3", run: "full-1" });
    expect(all.games).toHaveLength(5);
    for (const row of all.games) {
      expect(row).not.toHaveProperty("result_json");
    }
    // b/two: 1 scored win + 1 error -> 100% win rate
    // a/one@high: 1 win + 1 forfeit -> 50% win rate, avgTurns = (6 + 21) / 2 = 13.5
    // a/one@low: 0 wins + 1 loss -> 0% win rate, avgTurns = 21
    expect(all.summary.guessers.map((g) => [g.key, g.games, g.wins, g.winRate, g.forfeits, g.errors])).toEqual([
      ["b/two", 1, 1, 1, 0, 1],
      ["a/one@high", 2, 1, 0.5, 1, 0],
      ["a/one@low", 1, 0, 0, 0, 0],
    ]);
    expect(all.summary.guessers[1]!.avgTurns).toBe(13.5);
    expect(all.summary.guessers[1]!.avgTurnsOnWins).toBe(6);

    // Target solve rates, hardest first (errors excluded):
    // tokyo: 1 scored (forfeit), 0 wins -> 0
    // paris: 2 scored, 1 win -> 0.5
    // tiger: 1 scored, 1 win -> 1
    expect(all.summary.targets).toEqual([
      { id: "tokyo", title: "Tokyo", category: "place", tier: "hard", games: 1, wins: 0, rate: 0 },
      { id: "paris", title: "Paris", category: "place", tier: "easy", games: 2, wins: 1, rate: 0.5 },
      { id: "tiger", title: "Tiger", category: "animal", tier: "medium", games: 1, wins: 1, rate: 1 },
    ]);

    // Filter checks
    expect((await archive.benchGames({ season: "season-3", run: "full-1", guesser: "a/one", effort: "high" })).games).toHaveLength(2);
    expect((await archive.benchGames({ season: "season-3", run: "full-1", guesser: "a/one" })).games).toHaveLength(3);
    expect((await archive.benchGames({ season: "season-3", run: "full-1", target: "paris" })).games).toHaveLength(2);
    expect((await archive.benchGames({ season: "season-3", run: "full-1", outcome: "error" })).summary.targets[0]!.rate).toBeNull();
    expect((await archive.benchGames({ season: "season-3", run: "full-1", category: "animal" })).games).toHaveLength(1);
    expect((await archive.benchGames({ season: "season-3", run: "full-1", tier: "hard" })).games).toHaveLength(2);

    // Full GameResult lookup
    expect(await archive.benchGame("season-3", "full-1", s3Games[0]!.id)).toEqual(s3Games[0]);
    expect(await archive.benchGame("season-3", "full-1", "missing")).toBeNull();
  });

  it("gates /api/debug/bench/* behind Access auth and serves valid requests with no-store", async () => {
    const { archive, s3Games } = await seedBench();
    const jev: JevClient = { async decide() { return { answers: {}, usage: emptyUsage() }; } };
    const gamesApi: GamesApi = {
      start: async () => {},
      resume: async () => "ok",
      events: async () => new Response(""),
      access: async () => null,
      finished: async () => null,
    };
    const call = (path: string, allow: boolean, method = "GET") =>
      handleApi(
        new Request(`https://20questions.ganjoo.xyz${path}`, {
          method,
          ...(method === "POST" ? { headers: { Origin: "https://20questions.ganjoo.xyz" } } : {}),
        }),
        "1.2.3.4",
        {
          caps: new Caps(),
          games: gamesApi,
          jev,
          debug: archive,
          debugAccess: allow ? { verify: async () => true } : undefined,
        },
      );

    // Fail-closed 403 without Access auth
    for (const path of [
      "/api/debug/bench/runs",
      "/api/debug/bench/games?season=season-3&run=full-1",
      `/api/debug/bench/game?season=season-3&run=full-1&id=${encodeURIComponent(s3Games[0]!.id)}`,
    ]) {
      const denied = await call(path, false);
      expect(denied.status, path).toBe(403);
      expect(denied.headers.get("Cache-Control")).toBe("no-store");
    }

    // 405 on POST even when authenticated
    expect((await call("/api/debug/bench/runs", true, "POST")).status).toBe(405);

    // 400 on missing required params
    expect((await call("/api/debug/bench/games?season=season-3", true)).status).toBe(400);
    expect((await call("/api/debug/bench/game?season=season-3&run=full-1", true)).status).toBe(400);

    // 200 runs
    const runsRes = await call("/api/debug/bench/runs", true);
    expect(runsRes.status).toBe(200);
    expect(runsRes.headers.get("Cache-Control")).toBe("no-store");
    expect(await runsRes.json()).toEqual({
      runs: [
        { season: "season-3", run: "full-1", games: 5 },
        { season: "season-1", run: "pilot", games: 1 },
      ],
    });

    // 200 games with combined guesser@effort syntax and separate filters
    const combinedRes = await call("/api/debug/bench/games?season=season-3&run=full-1&guesser=a%2Fone%40high&tier=easy", true);
    expect(combinedRes.status).toBe(200);
    const combinedBody = (await combinedRes.json()) as { games: Array<Record<string, unknown>>; summary: { guessers: unknown[]; targets: unknown[] } };
    expect(combinedBody.games).toHaveLength(1);
    expect(combinedBody.games[0]).not.toHaveProperty("result_json");
    expect(combinedBody.games[0]).toMatchObject({ id: s3Games[0]!.id, target_tier: "easy", guesser_effort: "high" });
    expect(combinedBody.summary.guessers).toHaveLength(1);
    expect(combinedBody.summary.targets).toHaveLength(1);

    // 200 game and 404 unknown game
    const gameRes = await call(`/api/debug/bench/game?season=season-3&run=full-1&id=${encodeURIComponent(s3Games[0]!.id)}`, true);
    expect(gameRes.status).toBe(200);
    expect(gameRes.headers.get("Cache-Control")).toBe("no-store");
    expect(await gameRes.json()).toEqual(s3Games[0]);

    const missingRes = await call("/api/debug/bench/game?season=season-3&run=full-1&id=nope", true);
    expect(missingRes.status).toBe(404);
  });
});
