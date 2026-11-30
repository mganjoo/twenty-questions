import { motion } from "motion/react";
import { useEffect, useState } from "react";
import { type ModelStats, type SiteStats, type StumpedGame, fetchSiteStats, fetchStumped, modelName } from "../lib/clients";
import { Back, CategoryPill, Link } from "../ui";

const pct = (n: number, of: number) => (of ? Math.round((n / of) * 100) : 0);
const turns = (t: number | null) => (t == null ? "–" : t.toFixed(1));
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

function Models({ title, rows, small }: { title: string; rows: ModelStats[]; small?: boolean }) {
  return (
    <section className={`stats-section${small ? " small" : ""}`}>
      <h2>{title}</h2>
      <div className="board stats-board">
        <div className="row head">
          <div />
          <div>Model</div>
          <div className="hide-sm">Win rate</div>
          <div className="num">Win</div>
          <div className="num">Games</div>
          <div className="num hide-sm">Turns</div>
          <div className="num">Stumped</div>
        </div>
        {rows.map((r, i) => (
          <motion.div key={r.model} className="row panel" initial={{ opacity: 0, x: -24 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: i * 0.06 }}>
            <div className="rank">{i + 1}</div>
            <div>
              <div className="model">{modelName(r.model)}</div>
              <div className="maker">{r.model.split("/")[0]}</div>
            </div>
            <div className="bar hide-sm">
              <motion.div initial={{ width: 0 }} animate={{ width: `${pct(r.won, r.games)}%` }} transition={{ delay: 0.3 + i * 0.06, duration: 0.8 }} />
            </div>
            <div className="num">{pct(r.won, r.games)}%</div>
            <div className="num">{r.games}</div>
            <div className="num hide-sm">{turns(r.avgTurnsOnWins)}</div>
            <div className="num">{r.stumped}</div>
          </motion.div>
        ))}
      </div>
    </section>
  );
}

function Stumped() {
  const [games, setGames] = useState<StumpedGame[]>([]);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(true);
  const load = async (before?: string) => {
    setBusy(true);
    const page = await fetchStumped(before);
    if (page) {
      setGames((g) => (before ? [...g, ...page.games] : page.games));
      setMore(page.more);
    }
    setBusy(false);
  };
  useEffect(() => {
    load();
  }, []);

  if (!games.length) return null;
  return (
    <section className="stats-section">
      <h2>Stumped it</h2>
      <div className="stumped">
        {games.map((g) => (
          <Link key={g.id} className="stumped-row panel" href={`/game/${g.id}`}>
            <span className="stumped-thing">
              <span className="stumped-title">{g.title}</span>
              <CategoryPill category={g.category} />
            </span>
            <span className="muted">{modelName(g.guesser)}</span>
            <span className="muted stumped-date">{day(g.finished_at)}</span>
          </Link>
        ))}
      </div>
      {more && (
        <button className="btn small stumped-more" disabled={busy} onClick={() => load(games.at(-1)!.finished_at)}>
          Show more
        </button>
      )}
    </section>
  );
}

export function Stats() {
  const [stats, setStats] = useState<SiteStats | null | undefined>(undefined);
  useEffect(() => {
    fetchSiteStats().then(setStats);
  }, []);

  return (
    <div>
      <Back />
      <h1>Stats</h1>
      {stats === null && <p className="muted">Couldn't load stats.</p>}
      {stats?.played === 0 && <p className="muted">No games yet.</p>}
      {stats && stats.played > 0 && (
        <>
          <div className="headline">
            <div className="panel">
              <div className="big-num">{stats.played}</div>
              <div className="muted">games played</div>
            </div>
            <div className="panel">
              <div className="big-num">
                {stats.stumped} <span className="muted">· {pct(stats.stumped, stats.played)}%</span>
              </div>
              <div className="muted">stumped</div>
            </div>
            <div className="panel">
              <div className="big-num">{turns(stats.avgTurnsOnWins)}</div>
              <div className="muted">questions per win</div>
            </div>
          </div>
          <Models title="Guessers" rows={stats.guessers} />
          <Models title="Answerers" rows={stats.answerers} small />
          <Stumped />
        </>
      )}
    </div>
  );
}
