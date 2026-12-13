import { useEffect, useRef, useState } from "react";
import type { GameResult } from "../../../src/engine/types";
import { endLabel, turnViews, watchLabels } from "../lib/watch";
import { CategoryPill, Confetti, Link, Thinking } from "../ui";
import { EndCard, SecretPill, Turn, WatchHeader, useConvoFollow } from "../convo";

const SPEEDS = [1, 2, 4];

export function Replay({ path }: { path: string }) {
  const [game, setGame] = useState<GameResult | null>(null);
  const [shown, setShown] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState(1);
  const convo = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const [season, run, id] = path.split("/");
    fetch(`/data/${season}/${run}/games/${id}.json`).then((r) => r.json()).then(setGame);
  }, [path]);

  const events = game?.events.filter((e) => e.type !== "nudge") ?? [];
  const done = shown >= events.length;

  useEffect(() => {
    if (!game || !playing || done) return;
    const t = setTimeout(() => setShown((s) => s + 1), 1500 / speed);
    return () => clearTimeout(t);
  }, [game, playing, shown, speed, done]);

  const { onScroll, onInspectClick, pinToBottom } = useConvoFollow(convo, {
    enabled: !!game,
    deps: [shown, done],
  });

  if (!game) {
    return (
      <div className="game-box watch-box watch-state">
        <div className="game-wait">
          <Thinking />
        </div>
      </div>
    );
  }

  // Keep answerer explanations hidden until the secret is revealed at the end.
  const turns = turnViews(events.slice(0, shown), { hideNotes: !done });
  const won = done && game.outcome === "won";
  const end = endLabel(game);
  const labels = watchLabels({
    guesser: game.guesser,
    answerer: game.answerer,
    isHuman: game.guesser === "human",
    guesserAuto: game.guesserAuto,
    answererAuto: game.answererAuto,
  });

  return (
    <div className="game-box watch-box watch">
      <WatchHeader
        subnav={
          <Link className="box-back" href="/leaderboard">
            ← Leaderboard
          </Link>
        }
        guesser={labels.guesser}
        answerer={labels.answerer}
        turns={turns}
        result={done ? game : null}
        // The viewer didn't pick it, so the secret stays hidden until the end.
        secret={done ? <SecretPill title={game.target.title} /> : <CategoryPill category={game.target.category} />}
      />
      <div className="convo" ref={convo} onScroll={onScroll} onClick={onInspectClick}>
        {turns.map((t) => (
          <Turn key={t.turn} t={t} />
        ))}
        {done && <EndCard win={end.win} text={end.text} title={game.target.title} recap={game.recap ? { heading: labels.recapHeading, text: game.recap } : undefined} />}
      </div>
      <div className="box-dock">
        <div className="replay-controls">
          {done ? (
            <button
              type="button"
              className="btn small"
              aria-label="Replay"
              onClick={() => {
                pinToBottom();
                setShown(0);
              }}
            >
              ↺
            </button>
          ) : (
            <button type="button" className="btn small" aria-label={playing ? "Pause" : "Play"} onClick={() => setPlaying(!playing)}>
              {playing ? "❚❚" : "▶"}
            </button>
          )}
          <button type="button" className="btn small" aria-label={`Speed ${speed}x`} onClick={() => setSpeed(SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]!)}>
            {speed}×
          </button>
          {!done && (
            <button
              type="button"
              className="btn small"
              aria-label="Skip to end"
              onClick={() => {
                pinToBottom();
                setShown(events.length);
              }}
            >
              ⏭
            </button>
          )}
        </div>
      </div>
      {won && <Confetti />}
    </div>
  );
}
