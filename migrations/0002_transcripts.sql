-- What each model saw and said in a site game, for the debug viewer: the
-- guesser's full message list and the answerer's messages per turn (a Transcript
-- in src/engine/types.ts). Kept apart from games, which stats and the leaderboard read.
-- No key, visitor id or owner hash. Idempotent, like 0001_games.sql.
CREATE TABLE IF NOT EXISTS transcripts (
  game_id TEXT PRIMARY KEY,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS games_finished_at ON games (finished_at);
