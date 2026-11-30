import { AnimatePresence, motion } from "motion/react";
import { useEffect, useReducer, useRef, useState } from "react";
import { fetchArticle, searchArticles, type SearchHit } from "../../../src/engine/wiki";
import { signIn, signInTo, signOut, useAuth, useConnectError } from "../lib/auth";
import { classify, classifyHits, fetchStats, freeStatus, statsLine, isFreePair, modelName, type Pair, type StatsPart } from "../lib/clients";
import { keyNote, keyWorks, pickerState, type FreeStatus, type KeyNote } from "../lib/picker";
import { emptyWatch, endLabel, fetchGame, finishedWatch, liveTurns, recapView, resumeGame, startGame, watchGame, watchReducer } from "../lib/watch";
import { Confetti, Link, Thinking, categoryColor } from "../ui";
import { EndCard, ReportError, SecretPill, Turn, WatchHeader } from "../convo";
import type { Category } from "../../../src/engine/types";
import type { GameView, PauseReason } from "../../../src/server/events";
import { Home } from "./Home";
import { WHY_NO_MATCH, hitsView, searchPlaceholder } from "../lib/categories";
import { ModelPicker } from "./ModelPicker";
import { homeUrl, pairHome, parseHome, type HomeState } from "../lib/homeRoute";
import { navigate } from "../lib/nav";

/** The "No … match" line, with a Why? that expands inline. Remounted (collapsed) on each new query. */
function EmptyHits({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="hits-empty">
      <p>
        {text}{" "}
        <button type="button" className="why-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
          Why?
        </button>
      </p>
      {open && <p className="why-note">{WHY_NO_MATCH}</p>}
    </div>
  );
}

const KEY_NOTES: Record<KeyNote, { text: string; bad: boolean }> = {
  needs_limit: { text: "The key needs a spending limit and an expiry.", bad: false },
  out_of_credit: { text: "Your key is out of credit. Connect again for a new one.", bad: true },
  failed: { text: "Couldn't connect.", bad: true },
};

type Secret = { title: string; thumbnail?: string; category: Category };

// Filtering to one category leaves fewer rows, so ask for more; the server classifies up to 8 at once.
const SEARCH_LIMIT = 8;

function Pick({
  category,
  q,
  onCategory,
  onQ,
  onPick,
  pair,
  onPair,
  free,
}: {
  category: Category | null;
  q: string;
  onCategory: (c: Category | null) => void;
  onQ: (q: string) => void;
  onPick: (s: Secret) => void;
  pair: Pair;
  onPair: (p: Pair) => void;
  free: FreeStatus | null;
}) {
  const auth = useAuth();
  const { beside, locked } = pickerState(keyWorks(auth), pair, free);
  const note = keyNote(auth, useConnectError(), beside);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searchedFor, setSearchedFor] = useState("");
  const [failed, setFailed] = useState(false);
  const [cats, setCats] = useState<Record<string, Category | null>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [nope, setNope] = useState<string | null>(null);
  const box = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (category) box.current?.focus({ preventScroll: true });
  }, [category]);

  useEffect(() => {
    let live = true;
    if (!q.trim()) {
      setHits([]);
      setSearchedFor(q);
      return;
    }
    const t = setTimeout(async () => {
      const found = await searchArticles(q, fetch, SEARCH_LIMIT).catch(() => []);
      if (!live) return;
      setHits(found);
      setFailed(false);
      setSearchedFor(q);
      const todo = found.filter((h) => !(h.title in cats));
      if (!todo.length) return;
      const got = await classifyHits(todo.map(({ title, description }) => ({ title, description }))).catch(() => null);
      if (!live) return;
      if (got) setCats((prev) => ({ ...prev, ...Object.fromEntries(todo.map((h, i) => [h.title, got[i] ?? null])) }));
      else setFailed(true);
    }, 220);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q]);

  async function choose(h: SearchHit) {
    if (busy || !category) return;
    setBusy(h.title);
    setNope(null);
    try {
      const article = await fetchArticle(h.title);
      const c = await classify(article.title, article.summary);
      if (c.category !== category) {
        // Shake, then drop it: the full article says it isn't in this category after all.
        setNope(h.title);
        setTimeout(() => setCats((prev) => ({ ...prev, [h.title]: c.category })), 450);
        return;
      }
      onPick({ title: article.title, thumbnail: h.thumbnail, category });
    } catch {
      setNope(h.title);
    } finally {
      setBusy(null);
    }
  }

  const view = category && !locked ? hitsView({ category, q, searchedFor, hits, cats, failed }) : { kind: "none" as const };
  const results =
    view.kind === "rows" ? (
      <div className="hits">
        <AnimatePresence initial={false}>
          {view.rows.map((h, i) => (
            <motion.button
              key={h.title}
              layout="position"
              className="hit panel"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: busy && busy !== h.title ? 0.35 : 1, y: 0, x: nope === h.title ? [0, -10, 10, -6, 6, 0] : 0 }}
              exit={{ opacity: 0 }}
              transition={{ delay: i * 0.03 }}
              onClick={() => choose(h)}
              disabled={!!busy}
            >
              <div className="thumb" style={h.thumbnail ? { backgroundImage: `url(${h.thumbnail})` } : undefined} />
              <div className="hit-text">
                <div style={{ fontWeight: 600 }}>{h.title}</div>
                <div className="muted" style={{ fontSize: 14 }}>
                  {h.description}
                </div>
              </div>
              {busy === h.title && <Thinking />}
            </motion.button>
          ))}
        </AnimatePresence>
      </div>
    ) : view.kind === "thinking" ? (
      <div className="hits-wait">
        <Thinking />
      </div>
    ) : view.kind === "empty" ? (
      <EmptyHits key={q} text={view.text} />
    ) : view.kind === "failed" ? (
      <p className="hits-empty">Search isn't working right now.</p>
    ) : null;

  return (
    <Home picked={category} onPick={onCategory} searching={!!q.trim() && !locked}>
      {category && (
        <>
          <input
            ref={box}
            className={`search ${locked ? "locked" : ""}`}
            disabled={locked}
            placeholder={searchPlaceholder(category, locked)}
            value={locked ? "" : q}
            onChange={(e) => onQ(e.target.value)}
          />
          <ModelPicker pair={pair} onPair={onPair} free={free} beside={beside} onConnect={signIn} />
          {note && <p className={`key-note ${KEY_NOTES[note].bad ? "bad" : ""}`}>{KEY_NOTES[note].text}</p>}
          {results}
        </>
      )}
    </Home>
  );
}

function Setup({ secret: picked, pair, onStart, onBack }: { secret: Secret; pair: Pair; onStart: (id: string, s: Secret) => void; onBack: () => void }) {
  // Opened from a URL, the article comes without its picture; look it up.
  const [thumbnail, setThumbnail] = useState(picked.thumbnail);
  useEffect(() => {
    if (picked.thumbnail) return;
    let live = true;
    searchArticles(picked.title, fetch, 3)
      .then((hits) => live && setThumbnail(hits.find((h) => h.title === picked.title)?.thumbnail))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [picked.title, picked.thumbnail]);
  const secret = { ...picked, thumbnail };
  const [reveal, setReveal] = useState(true);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<StatsPart[] | null>(null);
  useEffect(() => {
    let live = true;
    fetchStats(secret.title).then((s) => live && setStats(statsLine(s)));
    return () => {
      live = false;
    };
  }, [secret.title]);

  async function start() {
    setStarting(true);
    setError(null);
    const r = await startGame(secret.title, reveal, pair);
    setStarting(false);
    if ("id" in r) onStart(r.id, secret);
    else setError(r.message);
  }

  return (
    <motion.div className="secret panel" initial={{ opacity: 0, scale: 0.92 }} animate={{ opacity: 1, scale: 1 }}>
      <div className="thumb" style={secret.thumbnail ? { backgroundImage: `url(${secret.thumbnail})` } : undefined} />
      <div className="secret-title">{secret.title}</div>
      {stats && (
        <div className="secret-stats">
          {stats.map((p, i) => (
            <span key={p.text}>
              {i > 0 && " · "}
              {p.href ? <Link href={p.href}>{p.text} ↗</Link> : p.text}
            </span>
          ))}
        </div>
      )}
      <div className="chips">
        <button
          className="chip"
          style={reveal ? { color: categoryColor(secret.category), borderColor: categoryColor(secret.category), background: `${categoryColor(secret.category)}1a` } : { opacity: 0.6 }}
          onClick={() => setReveal(!reveal)}
        >
          {reveal ? "👁" : "🙈"} {secret.category}
        </button>
      </div>
      <div className="cta-row">
        <button className="btn" onClick={onBack}>
          ←
        </button>
        <button className="btn primary" onClick={start} disabled={starting}>
          Start
        </button>
      </div>
      {error && <div className="start-error">{error}</div>}
    </motion.div>
  );
}

// `resume` is what this viewer may do (see GameView): anyone with a free game,
// only the owner with a player's game.
function Paused({ id, reason, resume }: { id: string; reason: PauseReason; resume: "yes" | "no" | "connect" }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connectError = useConnectError();

  async function retry() {
    setBusy(true);
    setError(null);
    const r = await resumeGame(id);
    setBusy(false);
    if ("message" in r) setError(r.message);
  }

  const down = reason === "model_unavailable";
  const mine = resume === "yes";
  // With no session we can't tell the owner from anyone else; an expired key leaves the owner with none.
  const canConnect = !down && (mine || (resume === "connect" && reason === "key_invalid"));
  const text = (canConnect && connectError ? KEY_NOTES[connectError].text : null) ?? error ?? (down ? "The model isn't responding." : `${mine ? "Your" : "The player's"} key ${reason === "key_out_of_credit" ? "is out of credit" : "has expired"}.`);
  return (
    <motion.div className="paused" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
      <p className="key-note">{text}</p>
      {mine && reason !== "key_invalid" && (
        <button type="button" className="btn primary" onClick={retry} disabled={busy}>
          Retry
        </button>
      )}
      {canConnect && (
        <button type="button" className="connect" onClick={() => signInTo(`/game/${id}?resume=1`)} disabled={busy}>
          Connect OpenRouter
        </button>
      )}
    </motion.div>
  );
}

function Watch({ id, view, back }: { id: string; view: GameView; back: boolean }) {
  // A finished game shows whole, as the end of a live one leaves it.
  const finished = view.status === "finished" ? view.result : null;
  const [s, dispatch] = useReducer(watchReducer, finished, (r) => (r ? finishedWatch(r) : emptyWatch()));
  const [lost, setLost] = useState(false);
  const works = keyWorks(useAuth());
  // Back from reconnecting with a fresh key: carry on once without another click.
  const autoResume = useRef(back);
  useEffect(() => {
    if (autoResume.current && works && s.paused) {
      autoResume.current = false;
      resumeGame(id);
    }
  }, [works, s.paused, id]);
  const bottom = useRef<HTMLDivElement>(null);
  useEffect(() => (finished ? undefined : watchGame(id, dispatch, () => setLost(true))), [id, finished]);
  useEffect(() => {
    if (!finished) bottom.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [s.events.length, s.thinking, s.asked, s.result, s.paused, finished]);

  const end = s.result ? endLabel(s.result) : lost ? { text: "Game over", win: false } : null;
  const won = s.result?.outcome === "won";
  const turns = liveTurns(s, !!end);
  const recap = recapView(s);
  const title = s.start?.title;
  return (
    <div className="watch">
      <WatchHeader guesser={s.start ? modelName(s.start.guesser) : "\u00a0"} answerer={s.start ? modelName(s.start.answerer) : "\u00a0"} turns={turns} result={s.result} secret={title ? <SecretPill title={title} /> : null} />
      <div className="convo">
        {turns.map((t) => (
          <Turn key={t.turn} t={t} />
        ))}
      </div>
      {!end && s.paused && view.status === "live" && <Paused id={id} reason={s.paused} resume={view.resume} />}
      {end && (
        <EndCard win={end.win} text={end.text} title={title ?? ""} recap={recap === undefined ? undefined : { by: modelName(s.result!.guesser), text: recap }}>
          <Link className="btn primary" href={s.start ? pairHome(s.start.guesser, s.start.answerer) : "/"}>
            Again
          </Link>
        </EndCard>
      )}
      {s.start && <ReportError gameId={id} turns={turns} />}
      {won && !finished && <Confetti />}
      <div ref={bottom} />
    </div>
  );
}

// /game/<id>: a game live, paused or finished, from a start, a reload or a link.
export function Game({ id, back }: { id: string; back: boolean }) {
  const [view, setView] = useState<GameView | null | { message: string } | undefined>(undefined);
  useEffect(() => {
    let live = true;
    setView(undefined);
    fetchGame(id).then((v) => live && setView(v));
    return () => {
      live = false;
    };
  }, [id]);
  if (view === undefined)
    return (
      <div className="game-wait">
        <Thinking />
      </div>
    );
  if (view === null || "message" in view)
    return (
      <div className="game-missing">
        <p>{view ? view.message : "Game not found."}</p>
        <Link href="/">Home</Link>
      </div>
    );
  return <Watch key={id} id={id} view={view} back={back} />;
}

export function Play({ route }: { route: string }) {
  const home = parseHome(route);
  const to = (next: Partial<HomeState>, push: boolean) => navigate(homeUrl({ ...home, ...next }), { replace: !push });
  // Pictures of articles picked from search, so Setup needn't look them up again.
  const thumbs = useRef(new Map<string, string>());
  const secret: Secret | null = home.category && home.title ? { title: home.title, category: home.category, thumbnail: thumbs.current.get(home.title) } : null;
  const auth = useAuth();
  const connected = !!keyWorks(auth);
  const { pair } = home;
  const busy = !!secret;
  // An out-of-credit key would pay for the free pair too and stall at once; drop it.
  useEffect(() => {
    if (auth?.error === "key_out_of_credit" && isFreePair(pair) && !busy) signOut();
  }, [auth, pair, busy]);
  const [free, setFree] = useState<FreeStatus | null>(null);
  // Refresh on the way back to Home so the count reflects the round just played.
  useEffect(() => {
    if (!connected && !busy) freeStatus().then(setFree);
  }, [connected, busy]);

  return (
    <div>
      {!secret && (
        <Pick
          category={home.category}
          q={home.q}
          onCategory={(category) => to({ category, q: "", title: null }, true)}
          onQ={(q) => to({ q }, false)}
          onPick={(s) => {
            if (s.thumbnail) thumbs.current.set(s.title, s.thumbnail);
            to({ title: s.title }, true);
          }}
          pair={pair}
          onPair={(p) => to({ pair: p }, false)}
          free={free}
        />
      )}
      {secret && <Setup key={secret.title} secret={secret} pair={pair} onBack={() => to({ title: null }, true)} onStart={(id) => navigate(`/game/${id}`)} />}
    </div>
  );
}
