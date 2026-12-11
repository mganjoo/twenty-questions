// `pnpm bench upload`: idempotent bulk upload of benchmark transcripts into D1 (`bench_games`).
// Never writes to web/public/data/ or git.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { GameResult } from "../engine/types";
import { ROOT, SEASON, paths } from "./config";

export const REMOTE_D1_NAME = "twenty-questions-games";
export const LOCAL_D1_ID = "DB-twenty-questions";
export const DEFAULT_MAX_BATCH_BYTES = 400_000;
export const DEFAULT_MAX_BATCH_STATEMENTS = 50;
// D1 enforces a 2 MB max row size; keep a margin for JSON wrapper overhead.
export const MAX_SINGLE_STATEMENT_BYTES = 1_800_000;

export const MIGRATION_PATH = join(ROOT, "migrations/0005_bench_games.sql");

export const BENCH_COLUMNS = [
  "season",
  "run",
  "id",
  "started_at",
  "target_id",
  "target_title",
  "target_category",
  "target_tier",
  "guesser",
  "guesser_effort",
  "answerer",
  "outcome",
  "turns_used",
  "guesser_cost_usd",
  "answerer_cost_usd",
  "judge_cost_usd",
  "duration_ms",
  "result_json",
] as const;

export interface UploadOptions {
  run: string;
  season: string;
  local: boolean;
  isPublic: boolean;
  persistTo?: string;
}

export interface BenchUploadRow {
  season: string;
  run: string;
  id: string;
  started_at: string;
  target_id: string;
  target_title: string;
  target_category: string;
  target_tier: string | null;
  guesser: string;
  guesser_effort: string | null;
  answerer: string;
  outcome: GameResult["outcome"];
  turns_used: number;
  guesser_cost_usd: number;
  answerer_cost_usd: number;
  judge_cost_usd: number;
  duration_ms: number;
  result_json: string;
}

export interface D1BatchStatement {
  sql: string;
  params?: string[];
}

export function parseUploadArgs(argv: string[]): UploadOptions {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  for (const arg of args) {
    if (arg === "--suite" || arg.startsWith("--suite=") || arg === "--targets-file" || arg.startsWith("--targets-file=")) {
      throw new Error("external suites (--suite / --targets-file) cannot be uploaded to D1 bench_games");
    }
  }
  const { values } = parseArgs({
    args,
    options: {
      run: { type: "string" },
      season: { type: "string", default: SEASON },
      local: { type: "boolean", default: false },
      public: { type: "boolean", default: false },
      "persist-to": { type: "string" },
    },
  });
  const run = values.run?.trim();
  if (!run) throw new Error("--run is required");
  const season = values.season?.trim();
  if (!season) throw new Error("--season cannot be empty");
  return {
    run,
    season,
    local: values.local!,
    isPublic: values.public!,
    ...(values["persist-to"] ? { persistTo: values["persist-to"] } : {}),
  };
}

export function loadTargetTiers(file: string): Map<string, string | null> {
  if (!existsSync(file)) return new Map();
  const list = JSON.parse(readFileSync(file, "utf8")) as Array<{ id?: unknown; tier?: unknown }>;
  const map = new Map<string, string | null>();
  for (const item of list) {
    if (typeof item?.id === "string") {
      map.set(item.id, typeof item.tier === "string" && item.tier ? item.tier : null);
    }
  }
  return map;
}

const isGameResult = (x: unknown): x is GameResult => {
  if (typeof x !== "object" || x === null) return false;
  const g = x as Partial<GameResult>;
  return (
    typeof g.id === "string" &&
    typeof g.guesser === "string" &&
    typeof g.answerer === "string" &&
    typeof g.target?.id === "string" &&
    typeof g.target?.title === "string" &&
    Array.isArray(g.events) &&
    typeof g.usage?.guesser?.cost === "number" &&
    typeof g.usage?.answerer?.cost === "number" &&
    typeof g.usage?.judge?.cost === "number"
  );
};

export function loadUploadGames(dir: string): { games: GameResult[]; skipped: string[] } {
  if (!existsSync(dir)) throw new Error(`Results directory not found: ${dir}`);
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  const games: GameResult[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    const full = join(dir, file);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(full, "utf8"));
    } catch (e) {
      throw new Error(`Invalid JSON in ${full}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (isGameResult(parsed)) games.push(parsed);
    else skipped.push(file);
  }
  return { games, skipped };
}

export function buildBenchRow(
  season: string,
  run: string,
  game: GameResult,
  targetTiers: ReadonlyMap<string, string | null>,
): BenchUploadRow {
  return {
    season,
    run,
    id: game.id,
    started_at: game.startedAt,
    target_id: game.target.id,
    target_title: game.target.title,
    target_category: game.target.category,
    target_tier: targetTiers.get(game.target.id) ?? null,
    guesser: game.guesser,
    guesser_effort: game.guesserEffort ?? null,
    answerer: game.answerer,
    outcome: game.outcome,
    turns_used: game.turnsUsed,
    guesser_cost_usd: game.usage.guesser.cost,
    answerer_cost_usd: game.usage.answerer.cost,
    judge_cost_usd: game.usage.judge.cost,
    duration_ms: Math.round(game.durationMs),
    result_json: JSON.stringify(game),
  };
}

// Formats a scalar JS value as a safe SQLite SQL literal.
// Single quotes are doubled; NUL bytes are concatenated via char(0) so SQLite
// never truncates strings; newlines, backslashes and unicode stay intact.
export function sqlLiteral(value: string | number | null): string {
  if (value === null) return "NULL";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Cannot serialize non-finite SQL number: ${value}`);
    return String(value);
  }
  if (!value.includes("\0")) return `'${value.replaceAll("'", "''")}'`;
  return value
    .split("\0")
    .map((part) => `'${part.replaceAll("'", "''")}'`)
    .join(" || char(0) || ");
}

// Inline the 17 metadata columns with sqlLiteral and bind `result_json` via
// `params` (a single string, matching D1 /raw's string[] schema) so the SQL
// statement stays ~350 bytes and never trips D1's 100 KB SQL statement limit.
export function buildInsertStatement(row: BenchUploadRow): D1BatchStatement {
  const meta = [
    sqlLiteral(row.season),
    sqlLiteral(row.run),
    sqlLiteral(row.id),
    sqlLiteral(row.started_at),
    sqlLiteral(row.target_id),
    sqlLiteral(row.target_title),
    sqlLiteral(row.target_category),
    sqlLiteral(row.target_tier),
    sqlLiteral(row.guesser),
    sqlLiteral(row.guesser_effort),
    sqlLiteral(row.answerer),
    sqlLiteral(row.outcome),
    sqlLiteral(row.turns_used),
    sqlLiteral(row.guesser_cost_usd),
    sqlLiteral(row.answerer_cost_usd),
    sqlLiteral(row.judge_cost_usd),
    sqlLiteral(row.duration_ms),
  ];
  return {
    sql: `INSERT OR REPLACE INTO bench_games (${BENCH_COLUMNS.join(", ")}) VALUES (${meta.join(", ")}, ?);`,
    params: [row.result_json],
  };
}

export function parseMigrationStatements(sql: string): D1BatchStatement[] {
  return sql
    .split(";")
    .map((s) => s.replace(/^\s*--.*$/gm, "").trim())
    .filter(Boolean)
    .map((s) => ({ sql: `${s};` }));
}

export function chunkBatch(
  statements: readonly D1BatchStatement[],
  opts: { maxBytes?: number; maxStatements?: number; maxSingleStatementBytes?: number } = {},
): D1BatchStatement[][] {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BATCH_BYTES;
  const maxStatements = opts.maxStatements ?? DEFAULT_MAX_BATCH_STATEMENTS;
  const maxSingle = Math.max(opts.maxSingleStatementBytes ?? MAX_SINGLE_STATEMENT_BYTES, maxBytes);
  if (maxBytes <= 2) throw new Error(`maxBytes must be > 2, got ${maxBytes}`);
  if (maxStatements < 1) throw new Error(`maxStatements must be >= 1, got ${maxStatements}`);

  const chunks: D1BatchStatement[][] = [];
  let current: D1BatchStatement[] = [];
  let currentBytes = 2; // "[" and "]"

  for (const stmt of statements) {
    const stmtBytes = Buffer.byteLength(JSON.stringify(stmt), "utf8");
    if (stmtBytes + 2 > maxSingle) {
      throw new Error(`Single statement (${stmtBytes} bytes) exceeds limit (${maxSingle} bytes)`);
    }
    const separator = current.length > 0 ? 1 : 0; // ","
    if (current.length > 0 && (current.length >= maxStatements || currentBytes + separator + stmtBytes > maxBytes)) {
      chunks.push(current);
      current = [];
      currentBytes = 2;
    }
    current.push(stmt);
    currentBytes += (current.length > 1 ? 1 : 0) + stmtBytes;
    if (currentBytes > maxBytes) {
      // Single statement larger than maxBytes (still under maxSingle): flush immediately so nothing else shares it.
      chunks.push(current);
      current = [];
      currentBytes = 2;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export function parseD1DatabaseUuid(stdout: string, name: string): string {
  const start = stdout.indexOf("[");
  const end = stdout.lastIndexOf("]");
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`Could not parse JSON array from \`cf d1 list\` output for "${name}"`);
  }
  const list = JSON.parse(stdout.slice(start, end + 1)) as Array<{ name?: unknown; uuid?: unknown }>;
  const match = list.find((d) => d.name === name);
  if (!match || typeof match.uuid !== "string" || !match.uuid) {
    throw new Error(`D1 database "${name}" not found`);
  }
  return match.uuid;
}

function assertD1Success(stdout: string): void {
  const start = stdout.indexOf("[");
  const end = stdout.lastIndexOf("]");
  if (start === -1 || end === -1 || end < start) return;
  const results = JSON.parse(stdout.slice(start, end + 1)) as Array<{ success?: boolean; error?: unknown }>;
  const failed = results.find((r) => r && r.success === false);
  if (failed) throw new Error(`D1 batch statement failed: ${JSON.stringify(failed)}`);
}

export interface D1Executor {
  resolveRemoteDbId(name: string): string;
  runBatch(dbId: string, statements: readonly D1BatchStatement[], opts: { local: boolean; persistTo?: string }): void;
}

function defaultCfBin(): string {
  const localBin = join(ROOT, "node_modules/.bin/cf");
  return existsSync(localBin) ? localBin : "cf";
}

export function createCfExecutor(cfBin = defaultCfBin()): D1Executor {
  const exec = (args: string[]) => {
    const res = spawnSync(cfBin, args, { encoding: "utf8", cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      const detail = [res.stderr, res.stdout].filter(Boolean).join("\n").trim();
      throw new Error(`cf ${args.slice(0, 3).join(" ")} exited with code ${res.status}${detail ? `:\n${detail}` : ""}`);
    }
    return res.stdout ?? "";
  };

  return {
    resolveRemoteDbId(name: string): string {
      const out = exec(["d1", "list", "--name", name, "--quiet"]);
      return parseD1DatabaseUuid(out, name);
    },
    runBatch(dbId: string, statements: readonly D1BatchStatement[], opts: { local: boolean; persistTo?: string }): void {
      if (!statements.length) return;
      const dir = mkdtempSync(join(tmpdir(), "tq-bench-upload-"));
      try {
        const file = join(dir, "batch.json");
        writeFileSync(file, JSON.stringify(statements));
        const args = ["d1", "raw"];
        if (opts.local) {
          args.push("--local");
          if (opts.persistTo) args.push("--persist-to", opts.persistTo);
        }
        args.push(dbId, "--batch", `@${file}`, "--quiet");
        const out = exec(args);
        assertD1Success(out);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

export interface UploadDeps {
  resultsDir?: string;
  targetsFile?: string;
  migrationSql?: string;
  executor?: D1Executor;
  maxBatchBytes?: number;
  maxBatchStatements?: number;
  log?: (msg: string) => void;
}

export interface UploadSummary {
  season: string;
  run: string;
  games: number;
  batches: number;
  skipped: string[];
  dbId: string;
}

export function uploadRun(opts: UploadOptions, deps: UploadDeps = {}): UploadSummary {
  const log = deps.log ?? console.log;
  const isPrivate = !opts.isPublic;
  const resultsDir = deps.resultsDir ?? paths.results(isPrivate, opts.run, opts.season);
  const targetsFile = deps.targetsFile ?? (isPrivate ? paths.privateTargets : paths.publicTargets);
  const migrationSql = deps.migrationSql ?? readFileSync(MIGRATION_PATH, "utf8");

  const { games, skipped } = loadUploadGames(resultsDir);
  if (!games.length) {
    throw new Error(`No game JSON files found in ${resultsDir}`);
  }
  const tiers = loadTargetTiers(targetsFile);
  const rows = games.map((g) => buildBenchRow(opts.season, opts.run, g, tiers));
  const statements = rows.map(buildInsertStatement);
  const chunks = chunkBatch(statements, {
    maxBytes: deps.maxBatchBytes,
    maxStatements: deps.maxBatchStatements,
  });

  const executor = deps.executor ?? createCfExecutor();
  const dbId = opts.local ? LOCAL_D1_ID : executor.resolveRemoteDbId(REMOTE_D1_NAME);
  const runOpts = { local: opts.local, ...(opts.persistTo ? { persistTo: opts.persistTo } : {}) };

  const kind = isPrivate ? "private" : "public";
  const target = opts.local ? "local D1" : `remote D1 (${REMOTE_D1_NAME})`;
  log(
    `Uploading ${rows.length} games (${opts.season} / ${opts.run}, ${kind}) to ${target} in ${chunks.length} ${chunks.length === 1 ? "batch" : "batches"}...`,
  );
  if (skipped.length) log(`Skipped ${skipped.length} non-game JSON ${skipped.length === 1 ? "file" : "files"}: ${skipped.join(", ")}`);

  executor.runBatch(dbId, parseMigrationStatements(migrationSql), runOpts);
  for (let i = 0; i < chunks.length; i++) {
    executor.runBatch(dbId, chunks[i]!, runOpts);
    if (chunks.length > 1) log(`  batch ${i + 1}/${chunks.length} (${chunks[i]!.length} games)`);
  }
  log(`Uploaded ${rows.length} games (${opts.season} / ${opts.run}) in ${chunks.length} ${chunks.length === 1 ? "batch" : "batches"}.`);

  return { season: opts.season, run: opts.run, games: rows.length, batches: chunks.length, skipped, dbId };
}

export async function uploadMain(argv: string[], deps?: UploadDeps): Promise<UploadSummary> {
  const opts = parseUploadArgs(argv);
  return uploadRun(opts, deps);
}
