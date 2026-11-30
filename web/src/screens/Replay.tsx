import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import type { GameResult } from "../../../src/engine/types";
import { modelName } from "../lib/clients";
import { Back, Confetti, Exchange, Thinking, TurnTrack, categoryColor, categoryLabel } from "../ui";

const SPEEDS = [1, 2, 4];

export function Replay({ path }: { path: string }) {
  const [game, setGame] = useState<GameResult | null>(null);
  const [shown, setShown] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [notes, setNotes] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const [season, run, id] = path.split("/");
    fetch(`data/${season}/${run}/games/${id}.json`).then((r) => r.json()).then(setGame);
  }, [path]);

  const events = game?.events.filter((e) => e.type !== "nudge") ?? [];
  const done = shown >= events.length;

  useEffect(() => {
    if (!game || !playing || done) return;
    const t = setTimeout(() => setShown((s) => s + 1), 1500 / speed);
    return () => clearTimeout(t);
  }, [game, playing, shown, speed, done]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [shown]);

  if (!game) return <Thinking />;
  const used = shown ? (events[shown - 1] as { turn: number }).turn : 0;
  const won = done && game.outcome === "won";

  return (
    <div>
      <Back to="#/leaderboard" />
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 12, flexWrap: "wrap" }}>
        <h1>{modelName(game.guesser)}</h1>
        <div className="chips">
          <span className="chip" style={{ color: categoryColor(categoryLabel(game.target.category)), borderColor: `${categoryColor(categoryLabel(game.target.category))}66` }}>
            {categoryLabel(game.target.category)}
          </span>
          <AnimatePresence>
            {done && (
              <motion.span className="chip on" initial={{ scale: 0 }} animate={{ scale: 1 }}>
                {game.target.title}
              </motion.span>
            )}
          </AnimatePresence>
        </div>
      </div>
      <TurnTrack used={used} won={won} />
      <div className="feed">
        {events.slice(0, shown).map((e, i) => (
          <Exchange key={i} e={e} showNotes={notes} />
        ))}
        {!done && playing && <Thinking />}
      </div>
      {done && (
        <motion.div className="result" initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }}>
          <div className={`big ${won ? "win" : "lose"}`}>{won ? `Got it in ${game.turnsUsed}` : "Stumped"}</div>
        </motion.div>
      )}
      {won && <Confetti />}
      <div className="controls">
        {done ? (
          <button className="btn small" onClick={() => setShown(0)}>
            ↺
          </button>
        ) : (
          <button className="btn small" onClick={() => setPlaying(!playing)}>
            {playing ? "❚❚" : "▶"}
          </button>
        )}
        <button className="btn small" onClick={() => setSpeed(SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]!)}>
          {speed}×
        </button>
        <button className={`btn small ${notes ? "primary" : ""}`} onClick={() => setNotes(!notes)}>
          📖
        </button>
        {!done && (
          <button className="btn small" onClick={() => setShown(events.length)}>
            ⏭
          </button>
        )}
      </div>
      <div ref={bottom} />
    </div>
  );
}
