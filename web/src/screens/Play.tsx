import { AnimatePresence, motion } from "motion/react";
import { useEffect, useReducer, useRef, useState } from "react";
import { fetchArticle, searchArticles, type SearchHit } from "../../../src/engine/wiki";
import { signIn, signOut, useAuth, useConnectError } from "../lib/auth";
import { FREE_PAIR, classify, classifyHits, fetchStats, freeStatus, statsLine, isFreePair, isModel, modelName, type Pair } from "../lib/clients";
import { keyNote, keyWorks, pickerState, type FreeStatus, type KeyNote } from "../lib/picker";
import { emptyWatch, endLabel, forgetGame, liveTurns, recapView, rememberGame, rememberedGame, resumeGame, startGame, watchGame, watchReducer } from "../lib/watch";
import { Confetti, Thinking, categoryColor } from "../ui";
import { EndCard, ReportError, SecretPill, Turn, WatchHeader } from "../convo";
import type { Category } from "../../../src/engine/types";
import type { PauseReason } from "../../../src/server/events";
import { Home } from "./Home";
import { hitsView, pickCategory, searchPlaceholder, type HomePick } from "../lib/categories";
import { ModelPicker } from "./ModelPicker";
import { forgetHome, saveHome, savedHome, type HomeReturn } from "../lib/signInReturn";

// The picks survive the OpenRouter sign-in redirect, which leaves the page.
const PAIR_KEY = "pair";
function savedPair(): Pair {
  try {
    const p = JSON.parse(sessionStorage.getItem(PAIR_KEY) ?? "null");
    return isModel(p?.guesser) && isModel(p?.answerer) ? { guesser: p.guesser, answerer: p.answerer } : FREE_PAIR;
  } catch {
    return FREE_PAIR;
  }
}
function savePair(p: Pair) {
  try {
    sessionStorage.setItem(PAIR_KEY, JSON.stringify(p));
  } catch {}
}

const KEY_NOTES: Record<KeyNote, { text: string; bad: boolean }> = {
  needs_limit: { text: "The key needs a spending limit and an expiry.", bad: false },
  out_of_credit: { text: "Your key is out of credit. Connect again for a new one.", bad: true },
  failed: { text: "Couldn't connect.", bad: true },
};

type Secret = HomeReturn["secret"] & {};

// Filtering to one category leaves fewer rows, so ask for more; the server classifies up to 8 at once.
const SEARCH_LIMIT = 8;

function Pick({
  onPick,
  pair,
  onPair,
  free,
  initial,
  onConnect,
}: {
  onPick: (s: Secret) => void;
  pair: Pair;
  onPair: (p: Pair) => void;
  free: FreeStatus | null;
  initial: HomePick | null;
  onConnect: (p: HomePick) => void;
}) {
  const auth = useAuth();
  const { beside, locked } = pickerState(keyWorks(auth), pair, free);
  const note = keyNote(auth, useConnectError(), beside);
  const [{ category, q }, setPick] = useState<HomePick>(initial ?? { category: null, q: "" });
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
      <p className="hits-empty">{view.text}</p>
    ) : view.kind === "failed" ? (
      <p className="hits-empty">Search isn't working right now.</p>
    ) : null;

  return (
    <Home picked={category} onPick={(c) => setPick((p) => pickCategory(p, c))} searching={!!q.trim() && !locked}>
      {category && (
        <>
          <input
            ref={box}
            className={`search ${locked ? "locked" : ""}`}
            disabled={locked}
            placeholder={searchPlaceholder(category, locked)}
            value={locked ? "" : q}
            onChange={(e) => setPick({ category, q: e.target.value })}
          />
          <ModelPicker pair={pair} onPair={onPair} free={free} beside={beside} onConnect={() => onConnect({ category, q })} />
          {note && <p className={`key-note ${KEY_NOTES[note].bad ? "bad" : ""}`}>{KEY_NOTES[note].text}</p>}
          {results}
        </>
      )}
    </Home>
  );
}

function Setup({ secret, pair, onStart, onBack }: { secret: Secret; pair: Pair; onStart: (id: string) => void; onBack: () => void }) {
  const [reveal, setReveal] = useState(true);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<string | null>(null);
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
    if ("id" in r) onStart(r.id);
    else setError(r.message);
  }

  return (
    <motion.div className="secret panel" initial={{ opacity: 0, scale: 0.92 }} animate={{ opacity: 1, scale: 1 }}>
      <div className="thumb" style={secret.thumbnail ? { backgroundImage: `url(${secret.thumbnail})` } : undefined} />
      <div className="secret-title">{secret.title}</div>
      {stats && <div className="secret-stats">{stats}</div>}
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

function Paused({ id, secret, reason }: { id: string; secret: Secret; reason: PauseReason }) {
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
  function reconnect() {
    rememberGame(id, secret);
    signIn();
  }

  const down = reason === "model_unavailable";
  const text = (!down && connectError ? KEY_NOTES[connectError].text : null) ?? error ?? (down ? "The model isn't responding." : reason === "key_out_of_credit" ? "Your key is out of credit." : "Your key has expired.");
  return (
    <motion.div className="paused" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
      <p className="key-note">{text}</p>
      {reason !== "key_invalid" && (
        <button type="button" className="btn primary" onClick={retry} disabled={busy}>
          Retry
        </button>
      )}
      {!down && (
        <button type="button" className="connect" onClick={reconnect} disabled={busy}>
          Connect OpenRouter
        </button>
      )}
    </motion.div>
  );
}

function Watch({ id, secret, onAgain, back }: { id: string; secret: Secret; onAgain: () => void; back: boolean }) {
  const [s, dispatch] = useReducer(watchReducer, undefined, emptyWatch);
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
  useEffect(() => watchGame(id, dispatch, () => setLost(true)), [id]);
  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [s.events.length, s.thinking, s.asked, s.result, s.paused]);

  const end = s.result ? endLabel(s.result) : lost ? { text: "Game over", win: false } : null;
  const won = s.result?.outcome === "won";
  const turns = liveTurns(s, !!end);
  const recap = recapView(s);
  return (
    <div className="watch">
      <WatchHeader guesser={s.start ? modelName(s.start.guesser) : "\u00a0"} answerer={s.start ? modelName(s.start.answerer) : "\u00a0"} turns={turns} result={s.result} secret={<SecretPill title={secret.title} />} />
      <div className="convo">
        {turns.map((t) => (
          <Turn key={t.turn} t={t} />
        ))}
      </div>
      {!end && s.paused && <Paused id={id} secret={secret} reason={s.paused} />}
      {end && (
        <EndCard win={end.win} text={end.text} title={secret.title} recap={recap === undefined ? undefined : { by: modelName(s.result!.guesser), text: recap }}>
          <button className="btn primary" onClick={onAgain}>
            Again
          </button>
        </EndCard>
      )}
      {s.start && <ReportError gameId={id} turns={turns} />}
      {won && <Confetti />}
      <div ref={bottom} />
    </div>
  );
}

export function Play() {
  // Set when coming back from reconnecting for a paused game.
  const [away] = useState(() => rememberedGame<Secret>());
  // Set when coming back from connecting on Home; used for this first visit only.
  const [back, setBack] = useState(() => (away ? null : savedHome()));
  const [secret, setSecret] = useState<Secret | null>(away?.secret ?? back?.secret ?? null);
  const [game, setGame] = useState<string | null>(away?.id ?? null);
  useEffect(forgetGame, []);
  useEffect(forgetHome, []);
  const auth = useAuth();
  const connected = !!keyWorks(auth);
  const [pair, setPair] = useState(savedPair);
  // An out-of-credit key would pay for the free pair too and stall at once; drop it.
  useEffect(() => {
    if (auth?.error === "key_out_of_credit" && isFreePair(pair) && !secret) signOut();
  }, [auth, pair, secret]);
  const [free, setFree] = useState<FreeStatus | null>(null);
  // Refresh on the way back to Home so the count reflects the round just played.
  useEffect(() => {
    if (!connected && !secret) freeStatus().then(setFree);
  }, [connected, secret]);

  return (
    <div>
      {!secret && (
        <Pick
          onPick={setSecret}
          pair={pair}
          onPair={(p) => {
            setPair(p);
            savePair(p);
          }}
          free={free}
          initial={back && { category: back.category, q: back.q }}
          onConnect={(p) => {
            if (p.category) saveHome({ category: p.category, q: p.q, secret });
            signIn();
          }}
        />
      )}
      {secret && !game && <Setup secret={secret} pair={pair} onBack={() => setSecret(null)} onStart={setGame} />}
      {secret && game && (
        <Watch
          key={game}
          id={game}
          secret={secret}
          back={game === away?.id}
          onAgain={() => {
            setBack(null);
            setGame(null);
            setSecret(null);
          }}
        />
      )}
    </div>
  );
}
