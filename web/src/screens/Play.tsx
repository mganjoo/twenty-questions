import { AnimatePresence, motion } from "motion/react";
import { useEffect, useReducer, useRef, useState } from "react";
import { fetchArticle, searchArticles, type SearchHit } from "../../../src/engine/wiki";
import { AUTO_MODEL, classify, classifyHits, fetchStats, refreshFreeStatus, statsLine, useFreeStatus, type StatsPart } from "../lib/clients";
import { EXHAUSTED_MESSAGE, freeGamesLabel, pickerState, roundsLeft, type FreeStatus, type PickerBeside } from "../lib/picker";
import { coachingView, comparedAiLabel, emptyWatch, endLabel, fetchGame, finishedWatch, giveUpGame, isComparableHumanResult, liveTurns, recapView, resumeGame, sourceGameScoreLine, startComparisonGame, startGame, startHumanGame, submitHumanTurn, turnsShown, watchGame, watchLabels, watchReducer, type Asked } from "../lib/watch";
import { Confetti, Link, Thinking, categoryColor, useLeaveGuard } from "../ui";
import { EndCard, MysteryPill, ReportError, SecretPill, Turn, WatchHeader } from "../convo";
import { CATEGORIES, type Category, type TargetCategory } from "../../../src/engine/types";
import type { GameView } from "../../../src/server/events";
import { Home } from "./Home";
import { WHY_NO_MATCH, hitsView, searchPlaceholder } from "../lib/categories";
import { homeUrl, parseHome, type HomeMode, type HomeState } from "../lib/homeRoute";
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
  resume,
  free,
}: {
  mode: HomeMode;
  onMode: (m: HomeMode) => void;
  category: Category | null;
  q: string;
  onCategory: (c: Category | null) => void;
  onQ: (q: string) => void;
  onPick: (s: Secret) => void;
  onStartHuman: (id: string) => void;
  resume?: ActiveHumanGame | null;
  free: FreeStatus | null;
}) {
  const { beside, locked } = pickerState(free, mode);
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
  }, [mode, category]);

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
    const r = await startHumanGame(category);
    setStarting(false);
    if ("id" in r) {
      saveActiveHumanGame({ id: r.id, category });
      onStartHuman(r.id);
    }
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
    <Home
      mode={mode}
      onMode={onMode}
      picked={category}
      onPick={onCategory}
      searching={mode === "ai" && !!q.trim() && !locked}
      resume={resume ? <ContinueGame game={resume} /> : null}
    >
      {category && mode === "ai" && (
        <>
          <input
            ref={box}
            className={`search ${locked ? "locked" : ""}`}
            disabled={locked}
            aria-describedby={beside === "exhausted" ? "ai-rounds-status" : undefined}
            placeholder={searchPlaceholder(category)}
            value={locked ? "" : q}
            onChange={(e) => onQ(e.target.value)}
          />
          <FreeRounds id="ai-rounds-status" beside={beside} rounds={roundsLeft(free, "ai")} />
          {results}
        </>
      )}
      {category && mode === "human" && (
        <div className="human-controls">
          <div className="cta-row human-start">
            <button type="button" className="btn primary" disabled={locked || starting} onClick={beginHuman}>
              Start
            </button>
          </div>
          {startError && <div className="start-error">{startError}</div>}
          <FreeRounds beside={beside} rounds={roundsLeft(free, "human")} />
        </div>
      )}
    </Home>
  );
}

function Setup({ secret: picked, onStart, onBack }: { secret: Secret; onStart: (id: string, s: Secret) => void; onBack: () => void }) {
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
    const r = await startGame(secret.title, reveal);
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

function Paused({ id }: { id: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function retry() {
    setBusy(true);
    setError(null);
    const r = await resumeGame(id);
    setBusy(false);
    if ("message" in r) setError(r.message);
  }

  return (
    <motion.div className="paused" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
      <p className="paused-note">{error ?? "The model isn't responding."}</p>
      <button type="button" className="btn primary" onClick={retry} disabled={busy}>
        Retry
      </button>
    </motion.div>
  );
}

const SendArrow = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 19V5" />
    <path d="M5 12l7-7 7 7" />
  </svg>
);

export const COMPOSER_PLACEHOLDER = "Ask a yes/no question or guess";
export const SEEN_HUMAN_INTRO_KEY = "tq:seen-human-intro";

export const ACTIVE_HUMAN_GAME_KEY = "tq:active-human-game";

type StorageLike = Pick<Storage, "getItem" | "setItem">;
type ClearableStorage = StorageLike & Pick<Storage, "removeItem">;

function defaultStorage(): ClearableStorage | undefined {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

export function hasSeenHumanIntro(storage: StorageLike | null | undefined = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(SEEN_HUMAN_INTRO_KEY) === "1";
  } catch {
    return false;
  }
}

export function markSeenHumanIntro(storage: StorageLike | null | undefined = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(SEEN_HUMAN_INTRO_KEY, "1");
  } catch {
    // Ignore storage errors (private mode, quota, blocked storage).
  }
}

// The human game this browser last started and can still play, so Home can offer a way back to it.
export type ActiveHumanGame = { id: string; category: Category };

export function readActiveHumanGame(storage: StorageLike | null | undefined = defaultStorage()): ActiveHumanGame | null {
  if (!storage) return null;
  try {
    const v = JSON.parse(storage.getItem(ACTIVE_HUMAN_GAME_KEY) ?? "null") as Partial<ActiveHumanGame> | null;
    return v && typeof v.id === "string" && v.id && typeof v.category === "string" ? { id: v.id, category: v.category } : null;
  } catch {
    return null;
  }
}

export function saveActiveHumanGame(game: ActiveHumanGame, storage: StorageLike | null | undefined = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(ACTIVE_HUMAN_GAME_KEY, JSON.stringify({ id: game.id, category: game.category }));
  } catch {
    // Ignore storage errors (private mode, quota, blocked storage).
  }
}

/** Forgets the stored game, but only if it's `id`: an old game's page mustn't clear a newer one. */
export function clearActiveHumanGame(id: string, storage: ClearableStorage | null | undefined = defaultStorage()): void {
  if (!storage) return;
  try {
    if (readActiveHumanGame(storage)?.id === id) storage.removeItem(ACTIVE_HUMAN_GAME_KEY);
  } catch {
    // Ignore storage errors.
  }
}

/** What Home does with a stored game once the server says where it stands. A failed check keeps it for next time. */
export function activeGameCheck(view: GameView | null | { message: string }): "show" | "clear" | "keep" {
  if (view === null) return "clear";
  if ("message" in view) return "keep";
  return view.status === "live" && view.mode === "human" && view.canPlay ? "show" : "clear";
}

function useActiveHumanGame(): ActiveHumanGame | null {
  const [shown, setShown] = useState<ActiveHumanGame | null>(null);
  useEffect(() => {
    const stored = readActiveHumanGame();
    if (!stored) return;
    let live = true;
    fetchGame(stored.id).then((view) => {
      const next = activeGameCheck(view);
      if (next === "clear") clearActiveHumanGame(stored.id);
      if (live && next === "show") setShown(stored);
    });
    return () => {
      live = false;
    };
  }, []);
  return shown;
}

export function ContinueGame({ game }: { game: ActiveHumanGame }) {
  return (
    <Link className="continue-game" href={`/game/${game.id}`} style={{ color: categoryColor(game.category) }}>
      Continue your {game.category} game →
    </Link>
  );
}

export function humanIntroParts(category: TargetCategory): { article: "a" | "an"; category: TargetCategory; pronoun: "who" | "who or what" | "what" } {
  const article = category === "animal" ? "an" : "a";
  const pronoun = category === "person" ? "who" : category === "fictional character" ? "who or what" : "what";
  return { article, category, pronoun };
}

export function HumanIntro({ category }: { category: TargetCategory }) {
  const { article, pronoun } = humanIntroParts(category);
  return (
    <p className="human-intro">
      The secret subject is {article}{" "}
      <strong style={{ color: categoryColor(category) }}>{category}</strong>. Ask yes/no questions to narrow it down and guess {pronoun} it is!
    </p>
  );
}

export function restoreFailedDraft(current: string, failed: string): string {
  return current.trim() ? current : failed;
}

// Follow the game to the bottom of the page, but never so far that the newest
// turn slides under the sticky header (a tall end card on a short screen).
export function followTop(scrollY: number, viewport: number, end: number, lastTurnTop: number | undefined, headBottom: number): number {
  const toEnd = scrollY + end - viewport;
  if (lastTurnTop === undefined) return toEnd;
  return Math.min(toEnd, scrollY + lastTurnTop - headBottom - 12);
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
  sending,
  error,
  onSend,
}: {
  sending: boolean;
  error: { code: string; message: string } | null;
  onSend: (text: string) => Promise<boolean>;
}) {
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

  const canRetry = !!error && (error.code === "unavailable" || error.code === "error") && !!trimmed;

  return (
    <div className="composer-wrap">
      <form className="composer" onSubmit={submit}>
        <input
          ref={inputRef}
          type="text"
          id="human-turn-input"
          name="question"
          aria-label={COMPOSER_PLACEHOLDER}
          className="composer-input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={COMPOSER_PLACEHOLDER}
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
          <p className="start-error">{error.message}</p>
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

export function shouldGuardLeave({ canPlay, isHuman, turnsCount }: { canPlay: boolean; isHuman: boolean; turnsCount: number }): boolean {
  return canPlay && isHuman && turnsCount > 0;
}

function Watch({ id, view }: { id: string; view: GameView }) {
  // A finished game shows whole, as the end of a live one leaves it.
  const finished = view.status === "finished" ? view.result : null;
  const [s, dispatch] = useReducer(watchReducer, finished, (r) => (r ? finishedWatch(r) : emptyWatch()));
  // The server no longer has this game (404 after the stream dropped).
  const [gone, setGone] = useState(false);
  const [pending, setPending] = useState<Asked | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [givingUp, setGivingUp] = useState(false);
  const [turnError, setTurnError] = useState<{ code: string; message: string } | null>(null);
  const [comparing, setComparing] = useState(false);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [seenIntro, setSeenIntro] = useState(() => hasSeenHumanIntro());
  const comparingRef = useRef(false);
  const bottom = useRef<HTMLDivElement>(null);
  const convo = useRef<HTMLDivElement>(null);
  useEffect(() => (finished ? undefined : watchGame(id, dispatch, () => setGone(true))), [id, finished]);
  useEffect(() => {
    if (!finished) {
      const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
      const end = bottom.current?.getBoundingClientRect().bottom;
      const last = convo.current?.lastElementChild?.getBoundingClientRect().top;
      const head = convo.current?.previousElementSibling;
      if (end === undefined) return;
      const headBottom = head instanceof HTMLElement ? (parseFloat(getComputedStyle(head).top) || 0) + head.offsetHeight : 0;
      const top = followTop(scrollY, innerHeight, end, last, headBottom);
      if (top > scrollY) scrollTo({ top, behavior: reduced ? "auto" : "smooth" });
    }
  }, [s.events.length, s.thinking, s.asked, pending, s.result, s.paused, finished]);

  const isHuman = (view.status === "live" && view.mode === "human") || s.start?.mode === "human" || s.start?.guesser === "human";
  const end = s.result ? endLabel(s.result) : gone ? { text: "Game over", win: false } : null;
  const won = s.result?.outcome === "won";
  const turns = liveTurns(s, !!end, pending);
  const recap = isHuman ? undefined : recapView(s);
  const coaching = isHuman ? undefined : coachingView(s);
  const title = s.result?.target.title ?? s.start?.title;
  const canPlay = view.status === "live" && !!view.canPlay && !end && !!s.start;
  useLeaveGuard(shouldGuardLeave({ canPlay, isHuman, turnsCount: turns.length }));
  const showIntro = canPlay && isHuman && turns.length === 0 && !seenIntro && !!s.start;
  const busy = !!pending || givingUp;
  const startCategory = s.start?.category;
  useEffect(() => {
    if (finished || s.result) clearActiveHumanGame(id);
    else if (canPlay && isHuman && startCategory && (CATEGORIES as readonly string[]).includes(startCategory)) {
      saveActiveHumanGame({ id, category: startCategory as Category });
    }
  }, [id, finished, s.result, canPlay, isHuman, startCategory]);

  async function onSend(text: string): Promise<boolean> {
    if (!seenIntro) {
      markSeenHumanIntro();
      setSeenIntro(true);
    }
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

  async function onCompare() {
    if (comparingRef.current) return;
    comparingRef.current = true;
    setComparing(true);
    setCompareError(null);
    const r = await startComparisonGame(id);
    if ("id" in r) {
      navigate(`/game/${r.id}`);
      return;
    }
    comparingRef.current = false;
    setComparing(false);
    setCompareError(r.message);
  }

  const comparedAi = view.status === "finished" ? view.comparedAi : undefined;
  const sourceGame = s.result?.sourceGame ?? s.start?.sourceGame;
  const canCompare = isHuman && isComparableHumanResult(s.result);
  const sourceScore = sourceGame ? sourceGameScoreLine(sourceGame) : null;

  const watchGuesser = s.result?.guesserAuto ? AUTO_MODEL : s.start?.guesser;
  const watchAnswerer = s.result?.answererAuto ? AUTO_MODEL : s.start?.answerer;
  const labels = watchLabels({
    guesser: watchGuesser,
    answerer: watchAnswerer,
    isHuman,
    guesserAuto: s.result?.guesserAuto || s.start?.guesser === AUTO_MODEL,
    answererAuto: s.result?.answererAuto || s.start?.answerer === AUTO_MODEL,
    hideModels: true,
  });
  const againHref = isHuman || sourceGame ? "/" : "/?m=ai";

  return (
    <div className="watch">
      {sourceGame && (
        <Link className="back watch-back" href={`/game/${sourceGame.id}`}>
          ← Your game
        </Link>
      )}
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
      <div className="convo" ref={convo}>
        {showIntro && s.start && <HumanIntro category={s.start.category} />}
        {turns.map((t) => (
          <Turn key={t.turn} t={t} />
        ))}
      </div>
      {canPlay && (
        <div className="play-controls">
          <Composer sending={busy} error={turnError} onSend={onSend} />
          <div className="play-secondary">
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
            <ReportError gameId={id} turns={turns} />
          </div>
        </div>
      )}
      {!end && s.paused && view.status === "live" && <Paused id={id} />}
      {end && (
        <EndCard
          win={end.win}
          text={end.text}
          title={title ?? ""}
          showWinTitle={isHuman}
          subtitle={sourceScore}
          recap={recap === undefined ? undefined : { heading: labels.recapHeading, text: recap }}
          coaching={coaching === undefined ? undefined : { heading: "How yours compared", text: coaching }}
        >
          <div className="end-actions">
            <Link className="btn primary" href={againHref}>
              Again
            </Link>
            {canCompare &&
              (comparedAi ? (
                <Link className="btn" href={`/game/${comparedAi.id}`}>
                  {comparedAiLabel(comparedAi)}
                </Link>
              ) : (
                <button type="button" className="btn" onClick={onCompare} disabled={comparing}>
                  See how AI does
                </button>
              ))}
            {sourceGame && (
              <Link className="btn" href={`/game/${sourceGame.id}`}>
                Your game
              </Link>
            )}
          </div>
          {compareError && <div className="start-error">{compareError}</div>}
        </EndCard>
      )}
      {s.start && !canPlay && (
        <div className="watch-footer">
          <ReportError gameId={id} turns={turns} />
        </div>
      )}
      {won && !finished && <Confetti />}
      <div ref={bottom} />
    </div>
  );
}

// /game/<id>: a game live, paused or finished, from a start, a reload or a link.
export function Game({ id }: { id: string }) {
  const [loaded, setLoaded] = useState<{ id: string; view: GameView | null | { message: string } } | null>(null);
  const prevId = useRef<string | null>(null);
  useEffect(() => {
    if (prevId.current !== null && prevId.current !== id) scrollTo(0, 0);
    prevId.current = id;
    let live = true;
    fetchGame(id).then((view) => {
      if (view === null || (!("message" in view) && view.status === "live" && !view.canPlay)) clearActiveHumanGame(id);
      if (live) setLoaded({ id, view });
    });
    return () => {
      live = false;
    };
  }, [id]);
  const view = loaded?.id === id ? loaded.view : undefined;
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
  return <Watch key={id} id={id} view={view} />;
}

export function Play({ route }: { route: string }) {
  const home = parseHome(route);
  const to = (next: Partial<HomeState>, push: boolean) => navigate(homeUrl({ ...home, ...next }), { replace: !push });
  // Pictures of articles picked from search, so Setup needn't look them up again.
  const thumbs = useRef(new Map<string, string>());
  const secret: Secret | null = home.mode === "ai" && home.category && home.title ? { title: home.title, category: home.category, thumbnail: thumbs.current.get(home.title) } : null;
  const free = useFreeStatus();
  const resume = useActiveHumanGame();
  const busy = !!secret;
  // Refresh on mount and on the way back to Home so the count reflects the round just played.
  useEffect(() => {
    if (!busy) refreshFreeStatus();
  }, [busy]);

  return (
    <div className="play-screen">
      {!secret && (
        <Pick
          mode={home.mode}
          onMode={(mode) => to({ mode, q: "", title: null }, true)}
          category={home.category}
          q={home.q}
          onCategory={(category) => to({ category, q: "", title: null }, true)}
          onQ={(q) => to({ q }, false)}
          onPick={(s) => {
            if (s.thumbnail) thumbs.current.set(s.title, s.thumbnail);
            to({ title: s.title }, true);
          }}
          onStartHuman={(id) => navigate(`/game/${id}`)}
          resume={resume}
          free={free}
        />
      )}
      {secret && <Setup key={secret.title} secret={secret} onBack={() => to({ title: null }, true)} onStart={(id) => navigate(`/game/${id}`)} />}
    </div>
  );
}
