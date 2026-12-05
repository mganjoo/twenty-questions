import { AnimatePresence, motion } from "motion/react";
import { useEffect, useReducer, useRef, useState } from "react";
import { fetchArticle, searchArticles, type SearchHit } from "../../../src/engine/wiki";
import { refreshFreeStatus, signIn, signInTo, signOut, useAuth, useConnectError, useFreeStatus } from "../lib/auth";
import { AUTO_ANSWERER, AUTO_MODEL, FREE_PAIR, classify, classifyHits, fetchStats, statsLine, isFreePair, type Pair, type StatsPart } from "../lib/clients";
import { EXHAUSTED_MESSAGE, freeGamesLabel, keyNote, keyWorks, pickerState, roundsLeft, type FreeStatus, type KeyNote, type PickerBeside } from "../lib/picker";
import { emptyWatch, endLabel, fetchGame, finishedWatch, giveUpGame, liveTurns, recapView, resumeGame, startGame, startHumanGame, submitHumanTurn, turnsShown, watchGame, watchLabels, watchReducer, type Asked } from "../lib/watch";
import { Confetti, Link, Thinking, categoryColor } from "../ui";
import { EndCard, MysteryPill, ReportError, SecretPill, Turn, WatchHeader } from "../convo";
import type { Category } from "../../../src/engine/types";
import type { GameView, PauseReason } from "../../../src/server/events";
import { Home } from "./Home";
import { WHY_NO_MATCH, hitsView, searchPlaceholder } from "../lib/categories";
import { HumanModelPicker, ModelPicker } from "./ModelPicker";
import { HUMAN_DEFAULT_PAIR, homeUrl, pairHome, parseHome, type HomeMode, type HomeState } from "../lib/homeRoute";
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

function FreeRounds({ beside, rounds, id }: { beside: PickerBeside; rounds: number; id?: string }) {
  if (beside === "exhausted") {
    return (
      <p id={id} className="rounds-status warn">
        {EXHAUSTED_MESSAGE}
      </p>
    );
  }
  const low = beside === "rounds" ? freeGamesLabel(rounds) : null;
  if (low) {
    return (
      <p id={id} className="rounds-status warn">
        {low}
      </p>
    );
  }
  return (
    <p className="rounds-status" aria-hidden="true">
      {"\u00a0"}
    </p>
  );
}

function Pick({
  mode,
  onMode,
  category,
  q,
  onCategory,
  onQ,
  onPick,
  onStartHuman,
  pair,
  onPair,
  free,
  connectEnabled,
}: {
  mode: HomeMode;
  onMode: (m: HomeMode) => void;
  category: Category | null;
  q: string;
  onCategory: (c: Category | null) => void;
  onQ: (q: string) => void;
  onPick: (s: Secret) => void;
  onStartHuman: (id: string) => void;
  pair: Pair;
  onPair: (p: Pair) => void;
  free: FreeStatus | null;
  connectEnabled: boolean;
}) {
  const auth = useAuth();
  const connectError = useConnectError();
  const { beside, locked } = pickerState(keyWorks(auth), pair, free, mode, connectEnabled);
  const note = connectEnabled ? keyNote(auth, connectError, beside) : null;
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searchedFor, setSearchedFor] = useState("");
  const [failed, setFailed] = useState(false);
  const [cats, setCats] = useState<Record<string, Category | null>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [nope, setNope] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const box = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setStartError(null);
  }, [mode, category, pair.answerer]);

  useEffect(() => {
    if (mode === "ai" && category) box.current?.focus({ preventScroll: true });
  }, [mode, category]);

  useEffect(() => {
    if (mode !== "ai") return;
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
  }, [mode, q]);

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

  async function beginHuman() {
    if (!category || locked || starting) return;
    setStarting(true);
    setStartError(null);
    const r = await startHumanGame(category, pair.answerer);
    setStarting(false);
    if ("id" in r) onStartHuman(r.id);
    else setStartError(r.message);
  }

  const view = mode === "ai" && category && !locked ? hitsView({ category, q, searchedFor, hits, cats, failed }) : { kind: "none" as const };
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
    <Home mode={mode} onMode={onMode} picked={category} onPick={onCategory} searching={mode === "ai" && !!q.trim() && !locked}>
      {category && mode === "ai" && (
        <>
          <input
            ref={box}
            className={`search ${locked ? "locked" : ""}`}
            disabled={locked}
            aria-describedby={!connectEnabled && beside === "exhausted" ? "ai-rounds-status" : undefined}
            placeholder={searchPlaceholder(category, locked, connectEnabled)}
            value={locked ? "" : q}
            onChange={(e) => onQ(e.target.value)}
          />
          {connectEnabled ? (
            <>
              <ModelPicker pair={pair} onPair={onPair} free={free} beside={beside} onConnect={signIn} />
              {note && <p className={`key-note ${KEY_NOTES[note].bad ? "bad" : ""}`}>{KEY_NOTES[note].text}</p>}
            </>
          ) : (
            <FreeRounds id="ai-rounds-status" beside={beside} rounds={roundsLeft(free, "ai")} />
          )}
          {results}
        </>
      )}
      {category && mode === "human" && (
        <div className="human-controls">
          <div className="cta-row human-start">
            {connectEnabled && beside === "connect" ? (
              <button type="button" className="connect connect-primary" onClick={signIn}>
                Connect OpenRouter
              </button>
            ) : (
              <button type="button" className="btn primary" disabled={locked || starting} onClick={beginHuman}>
                Start
              </button>
            )}
          </div>
          {note && <p className={`key-note ${KEY_NOTES[note].bad ? "bad" : ""}`}>{KEY_NOTES[note].text}</p>}
          {startError && <div className="start-error">{startError}</div>}
          {connectEnabled ? (
            <HumanModelPicker model={pair.answerer} onModel={(answerer) => onPair({ ...pair, answerer })} free={free} beside={beside} />
          ) : (
            <FreeRounds beside={beside} rounds={roundsLeft(free, "human")} />
          )}
        </div>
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
function Paused({ id, reason, resume, connectEnabled }: { id: string; reason: PauseReason; resume: "yes" | "no" | "connect"; connectEnabled: boolean }) {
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
  const canConnect = connectEnabled && !down && (mine || (resume === "connect" && reason === "key_invalid"));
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

const SendArrow = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 19V5" />
    <path d="M5 12l7-7 7 7" />
  </svg>
);

const KEY_TURN_ERRORS = new Set(["needs_key", "key_invalid", "key_out_of_credit"]);

function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => (typeof matchMedia === "function" ? matchMedia("(max-width: 640px)").matches : false));
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const mq = matchMedia("(max-width: 640px)");
    const on = () => setNarrow(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return narrow;
}

export const COMPOSER_PLACEHOLDER_DESKTOP = "Ask a yes/no question or make a guess…";
export const COMPOSER_PLACEHOLDER_MOBILE = "Ask a question or guess…";

export function restoreFailedDraft(current: string, failed: string): string {
  return current.trim() ? current : failed;
}

export async function sendComposerDraft({
  text,
  sending,
  setText,
  onSend,
  onClear,
}: {
  text: string;
  sending: boolean;
  setText: (next: string | ((cur: string) => string)) => void;
  onSend: (sent: string) => Promise<boolean>;
  onClear?: () => void;
}): Promise<boolean> {
  const sent = text.trim();
  if (sending || !sent) return false;
  setText("");
  onClear?.();
  const ok = await onSend(sent);
  if (!ok) setText((cur) => restoreFailedDraft(cur, sent));
  return ok;
}

export function Composer({
  id,
  sending,
  error,
  onSend,
  connectEnabled = false,
}: {
  id: string;
  sending: boolean;
  error: { code: string; message: string } | null;
  onSend: (text: string) => Promise<boolean>;
  connectEnabled?: boolean;
}) {
  const narrow = useNarrow();
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const submittingRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  const trimmed = text.trim();

  async function submit(e?: React.FormEvent) {
    e?.preventDefault();
    if (sending || submittingRef.current || !trimmed) return;
    submittingRef.current = true;
    try {
      await sendComposerDraft({
        text,
        sending,
        setText,
        onSend,
        onClear: () => inputRef.current?.focus({ preventScroll: true }),
      });
    } finally {
      submittingRef.current = false;
    }
  }

  const isKeyErr = !!error && KEY_TURN_ERRORS.has(error.code);
  const canRetry = !!error && (error.code === "unavailable" || error.code === "error") && !!trimmed;

  return (
    <div className="composer-wrap">
      <form className="composer" onSubmit={submit}>
        <input
          ref={inputRef}
          type="text"
          className="composer-input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={narrow ? COMPOSER_PLACEHOLDER_MOBILE : COMPOSER_PLACEHOLDER_DESKTOP}
          maxLength={300}
          autoComplete="off"
          enterKeyHint="send"
        />
        <button
          type="submit"
          className="composer-send"
          disabled={sending || !trimmed}
          onMouseDown={(e) => e.preventDefault()}
          aria-label="Send"
        >
          <SendArrow />
        </button>
      </form>
      {error && (
        <div className="composer-err rise">
          <p className={isKeyErr ? "key-note" : "start-error"}>{error.message}</p>
          {isKeyErr && connectEnabled && (
            <button type="button" className="connect" onClick={() => signInTo(`/game/${id}`)}>
              Connect OpenRouter
            </button>
          )}
          {canRetry && (
            <button type="button" className="btn small" onClick={() => submit()} disabled={sending}>
              Retry
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function Watch({ id, view, back }: { id: string; view: GameView; back: boolean }) {
  // A finished game shows whole, as the end of a live one leaves it.
  const finished = view.status === "finished" ? view.result : null;
  const [s, dispatch] = useReducer(watchReducer, finished, (r) => (r ? finishedWatch(r) : emptyWatch()));
  const [lost, setLost] = useState(false);
  const [pending, setPending] = useState<Asked | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [givingUp, setGivingUp] = useState(false);
  const [turnError, setTurnError] = useState<{ code: string; message: string } | null>(null);
  const works = keyWorks(useAuth());
  const connectEnabled = Boolean(useFreeStatus()?.connectEnabled);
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
    if (!finished) {
      const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
      bottom.current?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "end" });
    }
  }, [s.events.length, s.thinking, s.asked, pending, s.result, s.paused, finished]);

  const isHuman = (view.status === "live" && view.mode === "human") || s.start?.mode === "human" || s.start?.guesser === "human";
  const end = s.result ? endLabel(s.result) : lost ? { text: "Game over", win: false } : null;
  const won = s.result?.outcome === "won";
  const turns = liveTurns(s, !!end, pending);
  const recap = isHuman ? undefined : recapView(s);
  const title = s.result?.target.title ?? s.start?.title;
  const canPlay = view.status === "live" && !!view.canPlay && !end && !!s.start;
  const busy = !!pending || givingUp;

  async function onSend(text: string): Promise<boolean> {
    const turn = turnsShown(s.events) + 1;
    setConfirming(false);
    setTurnError(null);
    setPending({ turn, kind: "question", text });
    const r = await submitHumanTurn(id, text);
    setPending(null);
    if ("event" in r) {
      dispatch(r.event);
      if (r.result) dispatch({ type: "result", result: r.result });
      return true;
    }
    dispatch({ type: "clear_pending" });
    setTurnError({ code: r.error, message: r.message });
    return false;
  }

  async function onGiveUp() {
    if (busy) return;
    setGivingUp(true);
    setTurnError(null);
    const r = await giveUpGame(id);
    setGivingUp(false);
    setConfirming(false);
    if ("result" in r) {
      dispatch({ type: "result", result: r.result });
    } else {
      setTurnError({ code: r.error, message: r.message });
    }
  }

  const watchGuesser = s.result?.guesserAuto ? AUTO_MODEL : s.start?.guesser;
  const watchAnswerer = s.result?.answererAuto ? AUTO_MODEL : s.start?.answerer;
  const labels = watchLabels({
    guesser: watchGuesser,
    answerer: watchAnswerer,
    isHuman,
    guesserAuto: s.result?.guesserAuto || s.start?.guesser === AUTO_MODEL,
    answererAuto: s.result?.answererAuto || s.start?.answerer === AUTO_MODEL,
    hideModels: !connectEnabled,
  });
  const againHref = s.start
    ? !connectEnabled
      ? isHuman
        ? "/?m=you"
        : "/"
      : pairHome(watchGuesser ?? s.start.guesser, watchAnswerer ?? s.start.answerer)
    : "/";

  return (
    <div className="watch">
      <WatchHeader
        guesser={labels.guesser}
        answerer={labels.answerer}
        turns={turns}
        result={s.result}
        secret={
          title ? (
            <SecretPill title={title} category={isHuman && s.start ? s.start.category : undefined} />
          ) : isHuman && s.start ? (
            <MysteryPill category={s.start.category} />
          ) : null
        }
      />
      <div className="convo">
        {turns.map((t) => (
          <Turn key={t.turn} t={t} />
        ))}
      </div>
      {canPlay && (
        <div className="play-controls">
          <Composer id={id} sending={busy} error={turnError} onSend={onSend} connectEnabled={connectEnabled} />
          <div className="give-up-bar">
            {!confirming ? (
              <button type="button" className="give-up-btn" onClick={() => setConfirming(true)} disabled={busy}>
                Give up
              </button>
            ) : (
              <div className="give-up-confirm rise">
                <span>Reveal the secret?</span>
                <button type="button" className="btn small" onClick={() => setConfirming(false)} disabled={busy}>
                  Cancel
                </button>
                <button type="button" className="btn small danger" onClick={onGiveUp} disabled={busy}>
                  Give up
                </button>
              </div>
            )}
          </div>
        </div>
      )}
      {!end && s.paused && view.status === "live" && <Paused id={id} reason={s.paused} resume={view.resume} connectEnabled={connectEnabled} />}
      {end && (
        <EndCard
          win={end.win}
          text={end.text}
          title={title ?? ""}
          showWinTitle={isHuman}
          recap={recap === undefined ? undefined : { heading: labels.recapHeading, text: recap }}
        >
          <Link className="btn primary" href={againHref}>
            Again
          </Link>
        </EndCard>
      )}
      {s.start && (
        <div className={`watch-footer ${canPlay ? "with-controls" : ""}`}>
          <ReportError gameId={id} turns={turns} />
        </div>
      )}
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
  const secret: Secret | null = home.mode === "ai" && home.category && home.title ? { title: home.title, category: home.category, thumbnail: thumbs.current.get(home.title) } : null;
  const auth = useAuth();
  const free = useFreeStatus();
  const connectEnabled = Boolean(free?.connectEnabled);
  const connected = !!keyWorks(auth);
  const { pair } = home;
  const busy = !!secret;
  const isFree = home.mode === "human" ? pair.answerer === AUTO_ANSWERER : isFreePair(pair);
  // An out-of-credit key would pay for the free option too and stall at once; drop it.
  useEffect(() => {
    if (connectEnabled && auth?.error === "key_out_of_credit" && isFree && !busy) signOut();
  }, [connectEnabled, auth, isFree, busy]);
  // Refresh on the way back to Home so the count reflects the round just played.
  useEffect(() => {
    if (!busy && (!connected || !free)) refreshFreeStatus();
  }, [connected, busy]);

  return (
    <div>
      {!secret && (
        <Pick
          mode={home.mode}
          onMode={(mode) => to({ mode, q: "", title: null, pair: mode === "human" ? HUMAN_DEFAULT_PAIR : FREE_PAIR }, true)}
          category={home.category}
          q={home.q}
          onCategory={(category) => to({ category, q: "", title: null }, true)}
          onQ={(q) => to({ q }, false)}
          onPick={(s) => {
            if (s.thumbnail) thumbs.current.set(s.title, s.thumbnail);
            to({ title: s.title }, true);
          }}
          onStartHuman={(id) => navigate(`/game/${id}`)}
          pair={pair}
          onPair={(p) => to({ pair: p }, false)}
          free={free}
          connectEnabled={connectEnabled}
        />
      )}
      {secret && <Setup key={secret.title} secret={secret} pair={pair} onBack={() => to({ title: null }, true)} onStart={(id) => navigate(`/game/${id}`)} />}
    </div>
  );
}
