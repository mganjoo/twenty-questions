-- Uploaded benchmark transcripts, served only behind Cloudflare Access at /api/debug/bench/*.
-- Nothing outside the debug bench routes reads or writes this table.
-- Idempotent, like 0001_games.sql.
CREATE TABLE IF NOT EXISTS bench_games (
  season TEXT NOT NULL,
  run TEXT NOT NULL,
  id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_title TEXT NOT NULL,
  target_category TEXT NOT NULL,
  target_tier TEXT,
  guesser TEXT NOT NULL,
  guesser_effort TEXT,
  answerer TEXT NOT NULL,
  outcome TEXT NOT NULL,
  turns_used INTEGER NOT NULL,
  guesser_cost_usd REAL NOT NULL,
  answerer_cost_usd REAL NOT NULL,
  judge_cost_usd REAL NOT NULL,
  duration_ms INTEGER NOT NULL,
  result_json TEXT NOT NULL,
  PRIMARY KEY (season, run, id)
);
