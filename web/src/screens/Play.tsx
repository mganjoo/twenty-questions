import { AnimatePresence, motion } from "motion/react";
import { useEffect, useReducer, useRef, useState } from "react";
import { fetchArticle, searchArticles, type SearchHit } from "../../../src/engine/wiki";
import { useApiKey } from "../lib/auth";
import { FREE_MODEL, MODELS, classify, classifyHits, freeStatus, modelName } from "../lib/clients";
import { pickerState, type FreeStatus } from "../lib/picker";
import { emptyWatch, endLabel, startGame, turnsShown, watchGame, watchReducer } from "../lib/watch";
import { CATEGORY_COLORS, CategoryPill, Confetti, Exchange, Thinking, TurnTrack } from "../ui";
import type { Category } from "../../../src/engine/types";
import { Home } from "./Home";
import { ModelPicker } from "./ModelPicker";

// The pick survives the OpenRouter sign-in redirect, which leaves the page.
const MODEL_KEY = "model";
function savedModel() {
  try {
    const m = sessionStorage.getItem(MODEL_KEY);
    return m && MODELS.some((x) => x.id === m) ? m : FREE_MODEL;
  } catch {
    return FREE_MODEL;
  }
}
function saveModel(m: string) {
  try {
    sessionStorage.setItem(MODEL_KEY, m);
  } catch {}
}

interface Secret {
  title: string;
  thumbnail?: string;
  category: Category;
}

function Pick({ onPick, model, onModel, free }: { onPick: (s: Secret) => void; model: string; onModel: (m: string) => void; free: FreeStatus | null }) {
  const key = useApiKey();
  const { beside, locked } = pickerState(!!key, model === FREE_MODEL, free);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [cats, setCats] = useState<Record<string, Category | null>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [nope, setNope] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const t = setTimeout(async () => {
      const found = await searchArticles(q).catch(() => []);
      if (!live) return;
      setHits(found);
      const cats = await classifyHits(found.map(({ title, description }) => ({ title, description }))).catch(() => null);
      if (live && cats) setCats((prev) => ({ ...prev, ...Object.fromEntries(found.map((h, i) => [h.title, cats[i] ?? null])) }));
    }, 220);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q]);

  async function choose(h: SearchHit) {
    if (busy || !cats[h.title]) return;
    setBusy(h.title);
    setNope(null);
    try {
      const article = await fetchArticle(h.title);
      const c = await classify(article.title, article.summary);
      if (!c.category) {
        setNope(h.title);
        setCats((prev) => ({ ...prev, [h.title]: null }));
        return;
      }
      onPick({ title: article.title, thumbnail: h.thumbnail, category: c.category });
    } finally {
      setBusy(null);
    }
  }

  const list = (
    <div className="hits">
      <AnimatePresence>
        {hits.map((h, i) => (
          <motion.button
            key={h.title}
            className={`hit panel ${cats[h.title] === null ? "off" : ""}`}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: busy && busy !== h.title ? 0.35 : 1, y: 0, x: nope === h.title ? [0, -10, 10, -6, 6, 0] : 0 }}
            exit={{ opacity: 0 }}
            transition={{ delay: i * 0.03 }}
            onClick={() => choose(h)}
            disabled={!!busy || !cats[h.title]}
          >
            <div className="thumb" style={h.thumbnail ? { backgroundImage: `url(${h.thumbnail})` } : undefined} />
            <div className="hit-text">
              <div style={{ fontWeight: 600 }}>{h.title}</div>
              <div className="muted" style={{ fontSize: 14 }}>
                {h.description}
              </div>
            </div>
            {busy === h.title ? <Thinking /> : <CategoryPill category={cats[h.title]} />}
          </motion.button>
        ))}
      </AnimatePresence>
    </div>
  );

  return (
    <Home results={hits.length && !locked ? list : null}>
      <ModelPicker model={model} onModel={onModel} free={free} beside={beside} />
      <input
        className={`search ${locked ? "locked" : ""}`}
        autoFocus
        disabled={locked}
        placeholder={locked ? "Connect OpenRouter to play" : "Type something for the bot to guess"}
        value={locked ? "" : q}
        onChange={(e) => setQ(e.target.value)}
      />
    </Home>
  );
}

function Setup({ secret, onStart, onBack }: { secret: Secret; onStart: (id: string) => void; onBack: () => void }) {
  const [reveal, setReveal] = useState(true);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start() {
    setStarting(true);
    setError(null);
    const r = await startGame(secret.title, reveal);
    setStarting(false);
    if ("id" in r) onStart(r.id);
    else setError(r.message);
  }

  return (
    <motion.div className="secret panel" initial={{ opacity: 0, scale: 0.92 }} animate={{ opacity: 1, scale: 1 }}>
      <div className="thumb" style={secret.thumbnail ? { backgroundImage: `url(${secret.thumbnail})` } : undefined} />
      <div className="secret-title">{secret.title}</div>
      <div className="chips">
        <button
          className="chip"
          style={reveal ? { color: CATEGORY_COLORS[secret.category], borderColor: CATEGORY_COLORS[secret.category], background: `${CATEGORY_COLORS[secret.category]}1a` } : { opacity: 0.6 }}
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

function Watch({ id, secret, onAgain }: { id: string; secret: Secret; onAgain: () => void }) {
  const [s, dispatch] = useReducer(watchReducer, undefined, emptyWatch);
  const [lost, setLost] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  useEffect(() => watchGame(id, dispatch, () => setLost(true)), [id]);
  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [s.events.length, s.thinking, s.result]);

  const end = s.result ? endLabel(s.result) : lost ? { text: "Game over", win: false } : null;
  const won = s.result?.outcome === "won";
  return (
    <div>
      <div className="watch-head">
        <h2>
          {s.start ? (
            <>
              <span>{modelName(s.start.guesser)} asks ·</span> <span>{modelName(s.start.answerer)} answers</span>
            </>
          ) : (
            "\u00a0"
          )}
        </h2>
        <span className="chip">🤫 {secret.title}</span>
      </div>
      <TurnTrack used={turnsShown(s.events)} won={won} />
      <div className="feed">
        {s.events.map((e, i) => (
          <Exchange key={i} e={e} showReason />
        ))}
      </div>
      {!end && <Thinking />}
      {end && (
        <motion.div className="result" initial={{ opacity: 0, scale: 0.7 }} animate={{ opacity: 1, scale: 1 }} transition={{ type: "spring", stiffness: 200, damping: 15 }}>
          <div className={`big ${end.win ? "win" : "lose"}`}>{end.text}</div>
          <button className="btn primary" onClick={onAgain}>
            Again
          </button>
        </motion.div>
      )}
      {won && <Confetti />}
      <div ref={bottom} />
    </div>
  );
}

export function Play() {
  const [secret, setSecret] = useState<Secret | null>(null);
  const [game, setGame] = useState<string | null>(null);
  const key = useApiKey();
  const [model, setModel] = useState(savedModel);
  const [free, setFree] = useState<FreeStatus | null>(null);
  // Refresh on the way back to Home so the count reflects the round just played.
  useEffect(() => {
    if (!key && !secret) freeStatus().then(setFree);
  }, [key, secret]);

  return (
    <div>
      {!secret && (
        <Pick
          onPick={setSecret}
          model={model}
          onModel={(m) => {
            setModel(m);
            saveModel(m);
          }}
          free={free}
        />
      )}
      {secret && !game && <Setup secret={secret} onBack={() => setSecret(null)} onStart={setGame} />}
      {secret && game && (
        <Watch
          key={game}
          id={game}
          secret={secret}
          onAgain={() => {
            setGame(null);
            setSecret(null);
          }}
        />
      )}
    </div>
  );
}
