-- Every game the site has run, one row each, written when it finishes.
-- Nothing that identifies the player goes here: no IP, visitor id, cookie or key.
-- Idempotent: the worker also runs this before its first write (src/server/archive.ts).
CREATE TABLE IF NOT EXISTS games (
  id TEXT PRIMARY KEY,
  finished_at TEXT NOT NULL,
  target_title TEXT NOT NULL,
  target_revid INTEGER NOT NULL,
  category TEXT NOT NULL,
  guesser TEXT NOT NULL,
  answerer TEXT NOT NULL,
  reveal_category INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  turns_used INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  free INTEGER NOT NULL,
  app_version TEXT NOT NULL,
  result_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS games_target_title ON games (target_title);
