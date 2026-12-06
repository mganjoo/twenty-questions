-- 1:1 link from a finished human game to a comparison AI game played on the
-- same secret word. Created at game start so concurrent launches deduplicate.
-- Idempotent, like 0001_games.sql.
CREATE TABLE IF NOT EXISTS game_links (
  source_game_id TEXT PRIMARY KEY,
  ai_game_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
