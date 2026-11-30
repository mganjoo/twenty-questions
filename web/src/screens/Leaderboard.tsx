import { AnimatePresence, motion } from "motion/react";
import { useEffect, useState } from "react";
import type { LeaderboardRow } from "../../../src/engine/scoring";
import { modelName } from "../lib/clients";
import { Back, Link } from "../ui";

interface Replay {
  id: string;
  guesser: string;
  target: { title: string };
  outcome: string;
  turnsUsed: number;
}

interface Board {
  season: string;
  run: string;
  rows: LeaderboardRow[];
  replays: Replay[];
}

export async function loadBoard(): Promise<Board | null> {
  try {
    const idx = await (await fetch("/data/index.json")).json();
    return await (await fetch(`/data/${idx.latest.season}/${idx.latest.run}/leaderboard.json`)).json();
  } catch {
    return null;
  }
}

export function Leaderboard() {
  const [board, setBoard] = useState<Board | null | undefined>(undefined);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    loadBoard().then(setBoard);
  }, []);

  return (
    <div>
      <Back />
      <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
        <h1>Leaderboard</h1>
        {board?.run === "pilot" && <span className="tag">Pilot</span>}
      </div>
      {board === null && <p className="muted">No results yet.</p>}
      {board && (
        <div className="board">
          <div className="row head">
            <div />
            <div>Model</div>
            <div className="hide-sm">Win rate</div>
            <div className="num">Win</div>
            <div className="num">Turns</div>
            <div className="num hide-sm">$/game</div>
          </div>
          {board.rows.map((r, i) => (
            <motion.div key={r.guesser} initial={{ opacity: 0, x: -24 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: i * 0.06 }}>
              <button className="row panel" onClick={() => setOpen(open === r.guesser ? null : r.guesser)}>
                <div className="rank">{i + 1}</div>
                <div>
                  <div className="model">{modelName(r.guesser)}</div>
                  <div className="maker">{r.guesser.split("/")[0]}</div>
                </div>
                <div className="bar hide-sm">
                  <motion.div initial={{ width: 0 }} animate={{ width: `${r.winRate * 100}%` }} transition={{ delay: 0.3 + i * 0.06, duration: 0.8 }} />
                </div>
                <div className="num">{Math.round(r.winRate * 100)}%</div>
                <div className="num">{r.avgTurnsOnWins?.toFixed(1) ?? "–"}</div>
                <div className="num hide-sm">{r.costPerGame < 0.01 ? "<1¢" : `${(r.costPerGame * 100).toFixed(0)}¢`}</div>
              </button>
              <AnimatePresence>
                {open === r.guesser && (
                  <motion.div className="games" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }}>
                    {board.replays
                      .filter((g) => g.guesser === r.guesser)
                      .map((g) => (
                        <Link key={g.id} className="game-chip" href={`/replay/${board.season}/${board.run}/${g.id}`}>
                          <span className={g.outcome === "won" ? "w" : "l"}>{g.outcome === "won" ? "●" : "○"}</span>
                          {g.target.title}
                          <span className="muted">{g.turnsUsed}</span>
                        </Link>
                      ))}
                  </motion.div>
                )}
              </AnimatePresence>
            </motion.div>
          ))}
        </div>
      )}
    </div>
  );
}
