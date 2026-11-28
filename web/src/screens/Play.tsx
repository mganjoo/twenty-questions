import { AnimatePresence, motion } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ANSWER_TEXT, type Answer } from "../../../src/engine/rules";
import type { ChatClient } from "../../../src/engine/openrouter";
import { fetchArticle, fetchRedirects, searchArticles, type SearchHit } from "../../../src/engine/wiki";
import { useApiKey } from "../lib/auth";
import { FREE_MODEL, MODELS, classify, classifyHits, freeClient, freeStatus, modelName, userClient } from "../lib/clients";
import { pickerState, type FreeStatus } from "../lib/picker";
import { useHumanGame, type Secret } from "../lib/humanGame";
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

const HUMAN_ANSWERS: Answer[] = ["yes", "no", "not_sure"];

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
      const [redirects, c] = await Promise.all([fetchRedirects(article.title), classify(article.title, article.summary)]);
      if (!c.category) {
        setNope(h.title);
        setCats((prev) => ({ ...prev, [h.title]: null }));
        return;
      }
      onPick({ title: article.title, summary: article.summary, thumbnail: h.thumbnail, redirects, category: c.category });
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

function Setup({ secret, model, onStart, onBack, onNoFree }: { secret: Secret; model: string; onStart: (client: ChatClient, model: string, reveal: boolean) => void; onBack: () => void; onNoFree: () => void }) {
  const key = useApiKey();
  const [reveal, setReveal] = useState(true);
  const [starting, setStarting] = useState(false);

  async function start() {
    setStarting(true);
    const client = key ? userClient(key) : await freeClient().catch(() => null);
    setStarting(false);
    if (client) onStart(client, key ? model : FREE_MODEL, reveal);
    else onNoFree();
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
    </motion.div>
  );
}

function Game({ secret, client, model, reveal, onAgain }: { secret: Secret; client: ChatClient; model: string; reveal: boolean; onAgain: () => void }) {
  const { events, question, phase, result, answer } = useHumanGame(secret, client, model, reveal);
  const bottom = useRef<HTMLDivElement>(null);
  const shown = events.filter((e) => e.type !== "nudge");
  const used = shown.length ? (shown.at(-1) as { turn: number }).turn : 0;
  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [shown.length, phase]);

  useEffect(() => {
    if (phase !== "asking") return;
    const keys: Record<string, Answer> = { y: "yes", n: "no", s: "not_sure" };
    const onKey = (e: KeyboardEvent) => keys[e.key] && answer(keys[e.key]!);
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [phase, answer]);

  const won = result?.outcome === "won";
  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <h2 style={{ fontSize: 26 }}>{modelName(model)}</h2>
        <span className="chip">🤫 {secret.title}</span>
      </div>
      <TurnTrack used={used} won={won} />
      <div className="feed">
        {shown.map((e, i) => (
          <Exchange key={i} e={e} />
        ))}
      </div>
      <AnimatePresence mode="wait">
        {phase === "asking" && question && (
          <motion.div key={question} initial={{ opacity: 0, y: 30, scale: 0.96 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -20 }}>
            <div className="ask-card panel" style={{ marginTop: 18 }}>
              {question}
            </div>
            <div className="answer-pad">
              {HUMAN_ANSWERS.map((a) => (
                <button key={a} className={`a-${a}`} onClick={() => answer(a)}>
                  {ANSWER_TEXT[a]}
                </button>
              ))}
            </div>
          </motion.div>
        )}
        {phase === "judging" && question && (
          <motion.div key="judging" className="ask-card panel" style={{ marginTop: 18 }} initial={{ rotateX: 90 }} animate={{ rotateX: 0 }}>
            {question}?
          </motion.div>
        )}
        {phase === "thinking" && <Thinking key="thinking" />}
      </AnimatePresence>
      {result && (
        <motion.div className="result" initial={{ opacity: 0, scale: 0.7 }} animate={{ opacity: 1, scale: 1 }} transition={{ type: "spring", stiffness: 200, damping: 15 }}>
          <div className={`big ${won ? "win" : "lose"}`}>{won ? `Got it in ${result.turnsUsed}` : result.outcome === "lost" ? "You win" : "Game over"}</div>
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
  const [game, setGame] = useState<{ client: ChatClient; model: string; reveal: boolean; n: number } | null>(null);
  const round = useMemo(() => game?.n ?? 0, [game]);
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
      {secret && !game && (
        <Setup
          secret={secret}
          model={model}
          onBack={() => setSecret(null)}
          onNoFree={() => {
            setFree({ available: false, gamesLeft: 0 });
            setSecret(null);
          }}
          onStart={(client, model, reveal) => setGame({ client, model, reveal, n: round + 1 })}
        />
      )}
      {secret && game && (
        <Game
          key={game.n}
          secret={secret}
          client={game.client}
          model={game.model}
          reveal={game.reveal}
          onAgain={() => {
            setGame(null);
            setSecret(null);
          }}
        />
      )}
    </div>
  );
}
