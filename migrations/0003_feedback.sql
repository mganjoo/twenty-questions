-- Reports from viewers, for now only factual errors in a game's answers or
-- notes. `snapshot_json` holds the game's thing and models and, for one turn,
-- that turn's question, answer, reason and note, so a report reads on its own
-- even if the game never finishes. No IP, visitor id, cookie or key.
-- Idempotent, like 0001_games.sql.
CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  game_id TEXT NOT NULL,
  turn INTEGER,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  app_version TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS feedback_game ON feedback (game_id);
