import games from "../../migrations/0001_games.sql?raw";
import transcripts from "../../migrations/0002_transcripts.sql?raw";
import feedback from "../../migrations/0003_feedback.sql?raw";
import gameLinks from "../../migrations/0004_game_links.sql?raw";
import benchGames from "../../migrations/0005_bench_games.sql?raw";
import type { Message } from "../engine/openrouter";
import { MAX_TURNS, penalizedTurns } from "../engine/rules";
import type { GameResult, TargetCategory, Transcript } from "../engine/types";
import type { ComparedAi, GameMode } from "./events";
import type { FeedbackKind, FeedbackRow, ReportSource } from "./feedback";
import type { Archive, GameConfig, RunnerStatus } from "./runner";

// The slice of D1Database this uses, so tests can stand in a local SQLite.
export interface SqlDb {
  prepare(sql: string): SqlStatement;
  batch(statements: SqlStatement[]): Promise<unknown>;
}
export interface SqlStatement {
  bind(...values: unknown[]): SqlStatement;
  run(): Promise<unknown>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
}

const statements = (sql: string) => sql.split(";").map((s) => s.replace(/^\s*--.*$/gm, "").trim()).filter(Boolean);
const SCHEMA = [
  ...statements(games),
  ...statements(transcripts),
  ...statements(feedback),
  ...statements(gameLinks),
  ...statements(benchGames),
];

export interface GameStats {
  played: number;
  stumped: number;
  /** The most recent played-out game, and the most recent lost one. */
  lastId: string | null;
  lastStumpedId: string | null;
}

export interface GameRow {
  id: string;
  finished_at: string;
  target_title: string;
  target_revid: number;
  category: string;
  guesser: string;
  answerer: string;
  reveal_category: number;
  outcome: GameResult["outcome"];
  turns_used: number;
  cost_usd: number;
  free: number;
  app_version: string;
  result_json: string;
}

export type GameListing = Pick<GameRow, "id" | "finished_at" | "category" | "guesser" | "answerer" | "outcome" | "turns_used" | "cost_usd" | "app_version"> & { title: string };

export type SiteGameSort = "finished_at" | "title" | "guesser" | "answerer" | "outcome" | "turns_used" | "cost_usd";
export type SortDir = "asc" | "desc";

export interface SiteGamesQuery {
  q?: string;
  guesser?: string; // "human", "ai" (guesser != 'human'), or an exact model id
  outcome?: string;
  category?: string;
  sort?: SiteGameSort;
  dir?: SortDir;
  limit?: number;
  offset?: number;
  before?: string; // preserved for backwards compatibility
}

export interface SiteGamesResponse {
  games: GameListing[];
  total: number; // count matching active filters
  totalAll: number; // total archived games in table
  facets: {
    guessers: string[]; // distinct guesser values (sorted A–Z)
    categories: string[]; // distinct category values (sorted A–Z)
  };
}

const SITE_SORT_CONFIG: Record<SiteGameSort, { sql: string; defaultDir: SortDir }> = {
  finished_at: { sql: "finished_at", defaultDir: "desc" },
  title: { sql: "target_title COLLATE NOCASE", defaultDir: "asc" },
  guesser: { sql: "guesser COLLATE NOCASE", defaultDir: "asc" },
  answerer: { sql: "answerer COLLATE NOCASE", defaultDir: "asc" },
  outcome: { sql: "outcome COLLATE NOCASE", defaultDir: "asc" },
  turns_used: { sql: "turns_used", defaultDir: "desc" },
  cost_usd: { sql: "cost_usd", defaultDir: "desc" },
};

export const isSiteGameSort = (s: unknown): s is SiteGameSort =>
  typeof s === "string" && Object.prototype.hasOwnProperty.call(SITE_SORT_CONFIG, s);

export const isSortDir = (d: unknown): d is SortDir => d === "asc" || d === "desc";

export interface ThingListing {
  title: string;
  category: string;
  games: number;
  last_played: string;
}

// An answerer turn with the question event it produced. The last turn of a game
// that ended mid-answer has no answer.
export interface DebugAnswerTurn {
  turn: number | null;
  question: string;
  answer: string | null;
  messages: Message[];
}

export type DebugGameRow = Omit<GameRow, "result_json" | "outcome" | "finished_at"> & {
  outcome: GameResult["outcome"] | null;
  finished_at: string | null;
};

export type DebugResult = Omit<GameResult, "outcome"> & {
  outcome: GameResult["outcome"] | null;
};

export interface DebugGame {
  game: DebugGameRow;
  result: DebugResult;
  transcript: { guesser: Message[]; answerer: { system: string; turns: DebugAnswerTurn[] } } | null;
  live?: true;
  status?: RunnerStatus;
  startedAt?: string;
}

export type LiveGameStatus = RunnerStatus | "archived" | "missing";

export interface LiveGameListing {
  id: string;
  startedAt: string;
  mode: GameMode;
  category: TargetCategory;
  guesser: string;
  answerer: string;
  status: LiveGameStatus;
  title?: string;
  turns_used?: number;
  cost_usd?: number;
  outcome?: GameResult["outcome"] | null;
  reason?: string;
  finished_at?: string | null;
}

export type ArchivedGameSummary = Pick<GameRow, "id" | "target_title" | "guesser" | "answerer" | "outcome" | "turns_used" | "cost_usd" | "finished_at">;

export interface BenchRunSummary {
  season: string;
  run: string;
  games: number;
}

export interface BenchGameRow {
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
}

export interface BenchGamesFilter {
  season: string;
  run: string;
  guesser?: string;
  effort?: string;
  target?: string;
  outcome?: string;
  category?: string;
  tier?: string;
}

export interface BenchGuesserSummary {
  key: string;
  guesser: string;
  effort: string | null;
  games: number;
  wins: number;
  winRate: number;
  avgTurns: number;
  avgTurnsOnWins: number | null;
  forfeits: number;
  errors: number;
  costPerGame: number;
  guesserCostPerGame: number;
}

export interface BenchTargetSummary {
  id: string;
  title: string;
  category: string;
  tier: string | null;
  games: number;
  wins: number;
  rate: number | null;
}

export interface BenchGamesResponse {
  season: string;
  run: string;
  games: BenchGameRow[];
  summary: {
    guessers: BenchGuesserSummary[];
    targets: BenchTargetSummary[];
  };
}

const benchMean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

// Win rate per guesser@effort (best first) and solve rate per target (hardest first),
// excluding errors from win/solve denominators just like src/engine/scoring.ts.
export function summarizeBenchGames(rows: readonly BenchGameRow[]): BenchGamesResponse["summary"] {
  const byGuesser = new Map<string, BenchGameRow[]>();
  const byTarget = new Map<string, BenchTargetSummary>();

  for (const r of rows) {
    const key = r.guesser_effort ? `${r.guesser}@${r.guesser_effort}` : r.guesser;
    const list = byGuesser.get(key);
    if (list) list.push(r);
    else byGuesser.set(key, [r]);

    const t = byTarget.get(r.target_id) ?? {
      id: r.target_id,
      title: r.target_title,
      category: r.target_category,
      tier: r.target_tier,
      games: 0,
      wins: 0,
      rate: null,
    };
    byTarget.set(r.target_id, t);
    if (r.outcome !== "error") {
      t.games++;
      if (r.outcome === "won") t.wins++;
    }
  }

  const guessers: BenchGuesserSummary[] = [];
  for (const [key, all] of byGuesser) {
    const first = all[0]!;
    const scored = all.filter((g) => g.outcome !== "error");
    const wins = scored.filter((g) => g.outcome === "won");
    guessers.push({
      key,
      guesser: first.guesser,
      effort: first.guesser_effort,
      games: scored.length,
      wins: wins.length,
      winRate: scored.length ? wins.length / scored.length : 0,
      avgTurns: scored.length ? benchMean(scored.map((g) => penalizedTurns(g.outcome, g.turns_used))) : MAX_TURNS + 1,
      avgTurnsOnWins: wins.length ? benchMean(wins.map((g) => g.turns_used)) : null,
      forfeits: scored.filter((g) => g.outcome === "forfeit").length,
      errors: all.length - scored.length,
      costPerGame: benchMean(scored.map((g) => g.guesser_cost_usd + g.answerer_cost_usd + g.judge_cost_usd)),
      guesserCostPerGame: benchMean(scored.map((g) => g.guesser_cost_usd)),
    });
  }
  guessers.sort((a, b) => b.winRate - a.winRate || a.avgTurns - b.avgTurns || a.costPerGame - b.costPerGame || a.key.localeCompare(b.key));

  const targets = [...byTarget.values()]
    .map((t) => ({ ...t, rate: t.games ? t.wins / t.games : null }))
    .sort((a, b) => (a.rate ?? 2) - (b.rate ?? 2) || a.title.localeCompare(b.title));

  return { guessers, targets };
}

// Answerer turns run in the same order as the question events, one each.
export function debugTranscript(t: Transcript, result: Pick<GameResult, "events">): NonNullable<DebugGame["transcript"]> {
  const questions = result.events.filter((e) => e.type === "question");
  return {
    guesser: t.guesser,
    answerer: {
      system: t.answerer.system,
      turns: t.answerer.turns.map((a, i) => {
        const q = questions[i];
        return { turn: q?.turn ?? null, question: a.question, answer: q?.answer ?? null, messages: a.messages };
      }),
    },
  };
}

// Built only from the config's game fields and the result: nothing that
// identifies the player ever reaches the row.
export function gameRow(config: GameConfig, result: GameResult, appVersion: string, finishedAt = new Date()): GameRow {
  const u = result.usage;
  return {
    id: config.id,
    finished_at: finishedAt.toISOString(),
    target_title: config.title,
    target_revid: config.revid,
    category: config.category,
    guesser: config.guesser,
    answerer: config.answerer,
    reveal_category: config.revealCategory ? 1 : 0,
    outcome: result.outcome,
    turns_used: result.turnsUsed,
    cost_usd: u.guesser.cost + u.answerer.cost + u.judge.cost + (u.notes?.cost ?? 0) + (u.recap?.cost ?? 0) + (u.coaching?.cost ?? 0),
    free: 1,
    app_version: appVersion,
    result_json: JSON.stringify(result),
  };
}

export class D1Archive implements Archive {
  private ready: Promise<unknown> | undefined;

  constructor(
    private readonly db: SqlDb,
    private readonly appVersion: string,
  ) {}

  // Applies the migration once per isolate, so a fresh database (local dev, a
  // first deploy) works without a manual step.
  private schema() {
    this.ready ??= this.db.batch(SCHEMA.map((s) => this.db.prepare(s))).catch((e) => {
      this.ready = undefined;
      throw e;
    });
    return this.ready;
  }

  async save(config: GameConfig, result: GameResult, transcript?: Transcript): Promise<void> {
    await this.schema();
    const row = gameRow(config, result, this.appVersion);
    const cols = Object.keys(row);
    // OR IGNORE: a game is saved once, even if two paths race to finish it.
    const writes = [this.db.prepare(`INSERT OR IGNORE INTO games (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...Object.values(row))];
    if (transcript) writes.push(this.db.prepare("INSERT OR IGNORE INTO transcripts (game_id, json) VALUES (?, ?)").bind(config.id, JSON.stringify(transcript)));
    await this.db.batch(writes);
  }

  // Debug viewer (read-only). Filterable, sortable, paginated view of archived site games.
  async siteGames(o: SiteGamesQuery = {}): Promise<SiteGamesResponse> {
    await this.schema();
    const where: string[] = [];
    const args: unknown[] = [];
    const q = o.q?.trim();
    if (q) {
      where.push("(substr(id, 1, length(?)) = ? OR instr(lower(target_title), lower(?)) > 0)");
      args.push(q, q, q);
    }
    const guesser = o.guesser?.trim();
    if (guesser) {
      if (guesser === "ai") {
        where.push("guesser != 'human'");
      } else {
        where.push("guesser = ?");
        args.push(guesser);
      }
    }
    const outcome = o.outcome?.trim();
    if (outcome) {
      where.push("outcome = ?");
      args.push(outcome);
    }
    const category = o.category?.trim();
    if (category) {
      where.push("category = ?");
      args.push(category);
    }
    const before = o.before?.trim();
    if (before) {
      where.push("finished_at < ?");
      args.push(before);
    }

    const sortValid = o.sort === undefined || isSiteGameSort(o.sort);
    const sort: SiteGameSort = isSiteGameSort(o.sort) ? o.sort : "finished_at";
    const dir: SortDir = sortValid && isSortDir(o.dir) ? o.dir : SITE_SORT_CONFIG[sort].defaultDir;
    const orderDir = dir === "asc" ? "ASC" : "DESC";
    const orderBy =
      sort === "finished_at"
        ? `finished_at ${orderDir}, id DESC`
        : `${SITE_SORT_CONFIG[sort].sql} ${orderDir}, finished_at DESC, id DESC`;

    const limit = o.limit !== undefined && Number.isFinite(o.limit) ? Math.min(Math.max(Math.trunc(o.limit), 1), 200) : 50;
    const offset = o.offset !== undefined && Number.isFinite(o.offset) ? Math.max(Math.trunc(o.offset), 0) : 0;
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const [rowsRes, totalRow, totalAllRow, guesserRows, categoryRows] = await Promise.all([
      this.db
        .prepare(
          `SELECT id, finished_at, target_title AS title, category, guesser, answerer, outcome, turns_used, cost_usd, app_version
           FROM games ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
        )
        .bind(...args, limit, offset)
        .all<GameListing>(),
      this.db.prepare(`SELECT COUNT(*) AS n FROM games ${whereSql}`).bind(...args).first<{ n: number }>(),
      where.length ? this.db.prepare("SELECT COUNT(*) AS n FROM games").first<{ n: number }>() : Promise.resolve(null),
      this.db.prepare("SELECT DISTINCT guesser FROM games").all<{ guesser: string }>(),
      this.db.prepare("SELECT DISTINCT category FROM games").all<{ category: string }>(),
    ]);

    const total = Number(totalRow?.n ?? 0);
    const totalAll = where.length ? Number(totalAllRow?.n ?? 0) : total;
    const guessers = guesserRows.results
      .map((r) => r.guesser)
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b));
    const categories = categoryRows.results
      .map((r) => r.category)
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b));

    return { games: rowsRes.results, total, totalAll, facets: { guessers, categories } };
  }

  // Debug viewer (read-only). `q` matches an id prefix or a title substring, any case.
  async findGames(o: { q?: string; limit?: number; before?: string } = {}): Promise<GameListing[]> {
    return (await this.siteGames(o)).games;
  }

  // Every thing played, most recent first. The category is the latest game's.
  async things(): Promise<ThingListing[]> {
    await this.schema();
    const { results } = await this.db
      .prepare("SELECT target_title AS title, category, COUNT(*) AS games, MAX(finished_at) AS last_played FROM games GROUP BY target_title ORDER BY last_played DESC")
      .all<ThingListing>();
    return results;
  }

  async game(id: string): Promise<DebugGame | null> {
    await this.schema();
    const row = await this.db.prepare("SELECT * FROM games WHERE id = ?").bind(id).first<GameRow>();
    if (!row) return null;
    const t = await this.db.prepare("SELECT json FROM transcripts WHERE game_id = ?").bind(id).first<{ json: string }>();
    const { result_json, ...game } = row;
    const result = JSON.parse(result_json) as GameResult;
    return { game, result, transcript: t ? debugTranscript(JSON.parse(t.json), result) : null };
  }

  // Batch lookup for /api/debug/live so archived games don't wake their DOs.
  async archivedByIds(ids: readonly string[]): Promise<Map<string, ArchivedGameSummary>> {
    if (!ids.length) return new Map();
    await this.schema();
    const unique = [...new Set(ids)];
    const out = new Map<string, ArchivedGameSummary>();
    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      const placeholders = chunk.map(() => "?").join(", ");
      const { results } = await this.db
        .prepare(`SELECT id, target_title, guesser, answerer, outcome, turns_used, cost_usd, finished_at FROM games WHERE id IN (${placeholders})`)
        .bind(...chunk)
        .all<ArchivedGameSummary>();
      for (const r of results) out.set(r.id, r);
    }
    return out;
  }

  // A finished game as its page shows it; nothing about who played it.
  async result(id: string): Promise<GameResult | null> {
    await this.schema();
    const row = await this.db.prepare("SELECT result_json FROM games WHERE id = ?").bind(id).first<Pick<GameRow, "result_json">>();
    return row ? (JSON.parse(row.result_json) as GameResult) : null;
  }

  // A finished game, for a report on it.
  async reportSource(id: string): Promise<ReportSource | null> {
    await this.schema();
    const row = await this.db.prepare("SELECT target_title, target_revid, guesser, answerer, result_json FROM games WHERE id = ?").bind(id).first<GameRow>();
    if (!row) return null;
    return { title: row.target_title, revid: row.target_revid, guesser: row.guesser, answerer: row.answerer, events: (JSON.parse(row.result_json) as GameResult).events };
  }

  async addFeedback(r: { gameId: string; turn: number | null; kind: FeedbackKind; text: string; snapshot: unknown }, now = new Date()): Promise<string> {
    await this.schema();
    const row: FeedbackRow = {
      id: crypto.randomUUID(),
      created_at: now.toISOString(),
      game_id: r.gameId,
      turn: r.turn,
      kind: r.kind,
      text: r.text,
      snapshot_json: JSON.stringify(r.snapshot),
      app_version: this.appVersion,
    };
    const cols = Object.keys(row);
    await this.db.prepare(`INSERT INTO feedback (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...Object.values(row)).run();
    return row.id;
  }

  // Newest first, optionally for one game. At most 500.
  async feedback(game?: string): Promise<FeedbackRow[]> {
    await this.schema();
    const { results } = await this.db
      .prepare(`SELECT * FROM feedback ${game ? "WHERE game_id = ?" : ""} ORDER BY created_at DESC LIMIT 500`)
      .bind(...(game ? [game] : []))
      .all<FeedbackRow>();
    return results;
  }

  // Only games that were played out count: forfeits and errors say nothing
  // about how hard the thing is. Stumped = the guesser used every turn.
  // Human-guesser games are excluded so they don't skew AI stats.
  async stats(title: string): Promise<GameStats> {
    await this.schema();
    const latest = (outcomes: string) =>
      `(SELECT id FROM games WHERE target_title = ?1 AND guesser != 'human' AND outcome IN (${outcomes}) ORDER BY finished_at DESC, rowid DESC LIMIT 1)`;
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS played, COALESCE(SUM(outcome = 'lost'), 0) AS stumped,
         ${latest("'won', 'lost'")} AS lastId, ${latest("'lost'")} AS lastStumpedId
         FROM games WHERE target_title = ?1 AND guesser != 'human' AND outcome IN ('won', 'lost')`,
      )
      .bind(title)
      .first<{ played: number; stumped: number; lastId: string | null; lastStumpedId: string | null }>();
    return {
      played: Number(row?.played ?? 0),
      stumped: Number(row?.stumped ?? 0),
      lastId: row?.lastId ?? null,
      lastStumpedId: row?.lastStumpedId ?? null,
    };
  }

  // Active 1:1 comparison AI game for a finished human game. Returns null when
  // no link exists or the linked AI game archived with outcome = 'error'.
  async linkedAiGame(sourceGameId: string): Promise<ComparedAi | null> {
    await this.schema();
    const row = await this.db
      .prepare(
        `SELECT l.ai_game_id AS id, g.outcome AS outcome, g.turns_used AS turns_used
         FROM game_links l
         LEFT JOIN games g ON g.id = l.ai_game_id
         WHERE l.source_game_id = ?`,
      )
      .bind(sourceGameId)
      .first<{ id: string; outcome: GameResult["outcome"] | null; turns_used: number | null }>();
    if (!row || row.outcome === "error") return null;
    if (row.outcome == null) return { id: row.id };
    return { id: row.id, outcome: row.outcome, turnsUsed: Number(row.turns_used ?? 0) };
  }

  // Atomically claims the 1:1 link slot for `sourceGameId` (clearing any
  // previously errored linked AI game first). Returns the winning AI game id.
  async reserveLink(sourceGameId: string, aiGameId: string, now = new Date()): Promise<string> {
    await this.schema();
    await this.db.batch([
      this.db
        .prepare(
          `DELETE FROM game_links
           WHERE source_game_id = ?
             AND EXISTS (SELECT 1 FROM games g WHERE g.id = game_links.ai_game_id AND g.outcome = 'error')`,
        )
        .bind(sourceGameId),
      this.db
        .prepare("INSERT OR IGNORE INTO game_links (source_game_id, ai_game_id, created_at) VALUES (?, ?, ?)")
        .bind(sourceGameId, aiGameId, now.toISOString()),
    ]);
    const row = await this.db
      .prepare("SELECT ai_game_id FROM game_links WHERE source_game_id = ?")
      .bind(sourceGameId)
      .first<{ ai_game_id: string }>();
    return row?.ai_game_id ?? aiGameId;
  }

  // Rolls back a reserved link if cap claim or game start failed.
  async removeLink(sourceGameId: string, aiGameId: string): Promise<void> {
    await this.schema();
    await this.db
      .prepare("DELETE FROM game_links WHERE source_game_id = ? AND ai_game_id = ?")
      .bind(sourceGameId, aiGameId)
      .run();
  }

  // Access-gated debug views over uploaded benchmark transcripts (bench_games).
  // Nothing outside /api/debug/bench/* calls these.
  async benchRuns(): Promise<BenchRunSummary[]> {
    await this.schema();
    const { results } = await this.db
      .prepare("SELECT season, run, COUNT(*) AS games FROM bench_games GROUP BY season, run ORDER BY season DESC, run ASC")
      .all<BenchRunSummary>();
    return results.map((r) => ({ season: r.season, run: r.run, games: Number(r.games ?? 0) }));
  }

  async benchGames(f: BenchGamesFilter): Promise<BenchGamesResponse> {
    await this.schema();
    const where = ["season = ?", "run = ?"];
    const args: unknown[] = [f.season, f.run];
    if (f.guesser) {
      where.push("guesser = ?");
      args.push(f.guesser);
    }
    if (f.effort) {
      where.push("guesser_effort = ?");
      args.push(f.effort);
    }
    if (f.target) {
      where.push("target_id = ?");
      args.push(f.target);
    }
    if (f.outcome) {
      where.push("outcome = ?");
      args.push(f.outcome);
    }
    if (f.category) {
      where.push("target_category = ?");
      args.push(f.category);
    }
    if (f.tier) {
      where.push("target_tier = ?");
      args.push(f.tier);
    }
    const { results } = await this.db
      .prepare(
        `SELECT season, run, id, started_at, target_id, target_title, target_category, target_tier,
                guesser, guesser_effort, answerer, outcome, turns_used,
                guesser_cost_usd, answerer_cost_usd, judge_cost_usd, duration_ms
         FROM bench_games
         WHERE ${where.join(" AND ")}
         ORDER BY id ASC`,
      )
      .bind(...args)
      .all<BenchGameRow>();
    const games = results.map(benchGameRow);
    return { season: f.season, run: f.run, games, summary: summarizeBenchGames(games) };
  }

  async benchGame(season: string, run: string, id: string): Promise<GameResult | null> {
    await this.schema();
    const row = await this.db
      .prepare("SELECT result_json FROM bench_games WHERE season = ? AND run = ? AND id = ?")
      .bind(season, run, id)
      .first<{ result_json: string }>();
    return row ? (JSON.parse(row.result_json) as GameResult) : null;
  }
}

const benchGameRow = (r: BenchGameRow): BenchGameRow => ({
  season: r.season,
  run: r.run,
  id: r.id,
  started_at: r.started_at,
  target_id: r.target_id,
  target_title: r.target_title,
  target_category: r.target_category,
  target_tier: r.target_tier ?? null,
  guesser: r.guesser,
  guesser_effort: r.guesser_effort ?? null,
  answerer: r.answerer,
  outcome: r.outcome,
  turns_used: Number(r.turns_used ?? 0),
  guesser_cost_usd: Number(r.guesser_cost_usd ?? 0),
  answerer_cost_usd: Number(r.answerer_cost_usd ?? 0),
  judge_cost_usd: Number(r.judge_cost_usd ?? 0),
  duration_ms: Number(r.duration_ms ?? 0),
});
