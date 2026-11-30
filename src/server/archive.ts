import schema from "../../migrations/0001_games.sql?raw";
import type { GameResult } from "../engine/types";
import type { Archive, GameConfig } from "./runner";

// The slice of D1Database this uses, so tests can stand in a local SQLite.
export interface SqlDb {
  prepare(sql: string): SqlStatement;
  batch(statements: SqlStatement[]): Promise<unknown>;
}
export interface SqlStatement {
  bind(...values: unknown[]): SqlStatement;
  run(): Promise<unknown>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
}

export interface GameStats {
  played: number;
  stumped: number;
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

// Built only from the config's game fields and the result: the payer's
// visitor id or owner hash never reaches the row.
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
    cost_usd: u.guesser.cost + u.answerer.cost + u.judge.cost + (u.notes?.cost ?? 0) + (u.recap?.cost ?? 0),
    free: config.payer.kind === "free" ? 1 : 0,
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
    this.ready ??= this.db.batch(schema.split(";").map((s) => s.replace(/^\s*--.*$/gm, "").trim()).filter(Boolean).map((s) => this.db.prepare(s))).catch((e) => {
      this.ready = undefined;
      throw e;
    });
    return this.ready;
  }

  async save(config: GameConfig, result: GameResult): Promise<void> {
    await this.schema();
    const row = gameRow(config, result, this.appVersion);
    const cols = Object.keys(row);
    // OR IGNORE: a game is saved once, even if two paths race to finish it.
    await this.db
      .prepare(`INSERT OR IGNORE INTO games (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
      .bind(...Object.values(row))
      .run();
  }

  // Only games that were played out count: forfeits and errors say nothing
  // about how hard the thing is. Stumped = the guesser used every turn.
  async stats(title: string): Promise<GameStats> {
    await this.schema();
    const row = await this.db
      .prepare("SELECT COUNT(*) AS played, COALESCE(SUM(outcome = 'lost'), 0) AS stumped FROM games WHERE target_title = ? AND outcome IN ('won', 'lost')")
      .bind(title)
      .first<{ played: number; stumped: number }>();
    return { played: Number(row?.played ?? 0), stumped: Number(row?.stumped ?? 0) };
  }
}
