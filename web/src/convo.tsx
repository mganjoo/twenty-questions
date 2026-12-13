import { motion } from "motion/react";
import { useCallback, useContext, useEffect, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from "react";
import { ANSWER_TEXT } from "../../src/engine/rules";
import { convoFollowTop, headStatus, isNearBottom, questionsLeftLabel, sendReport, stripCells, wikiUrl, type TurnView, type WatchSide } from "./lib/watch";
import { navigate } from "./lib/nav";
import type { GameResult, TargetCategory } from "../../src/engine/types";
import { parseReasoning } from "./reasoning";
import { HomeIcon, LeaveGuardStateContext, categoryColor, handleWordmarkClick } from "./ui";

/**
 * Manages internal scrolling for `.convo` inside the boxed game container:
 * - Follows new turns smoothly when pinned to the bottom, without pushing the latest turn
 *   above the top when a tall EndCard lands.
 * - Preserves reading position when the user scrolls up or expands an earlier turn's details.
 * - Keeps the latest answer visible when the container shrinks (e.g., mobile keyboard opening).
 */
export function useConvoFollow(
  convoRef: RefObject<HTMLDivElement | null>,
  { enabled, deps }: { enabled: boolean; deps: readonly unknown[] },
) {
  const pinnedRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const programmaticUntilRef = useRef(0);

  const onScroll = useCallback(() => {
    const el = convoRef.current;
    if (!el) return;
    if (isNearBottom(el)) {
      pinnedRef.current = true;
    } else if (el.scrollTop < lastScrollTopRef.current - 2) {
      pinnedRef.current = false;
    } else if (Date.now() > programmaticUntilRef.current) {
      pinnedRef.current = false;
    }
    lastScrollTopRef.current = el.scrollTop;
  }, [convoRef]);

  const onInspectClick = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      const el = convoRef.current;
      if (!el || !(e.target instanceof Element)) return;
      const toggle = e.target.closest("[data-think], [data-info]");
      if (!toggle) return;
      const turnEl = toggle.closest(".turn");
      const turns = el.querySelectorAll(".turn");
      const lastTurn = turns[turns.length - 1];
      if (turnEl && lastTurn && turnEl !== lastTurn) {
        pinnedRef.current = false;
      }
    },
    [convoRef],
  );

  const pinToBottom = useCallback(() => {
    pinnedRef.current = true;
  }, []);

  // Follow new live events when pinned to the bottom.
  useEffect(() => {
    if (!enabled || !pinnedRef.current) return;
    const el = convoRef.current;
    if (!el) return;
    const turns = el.querySelectorAll<HTMLElement>(".turn");
    const lastTurn = turns[turns.length - 1];
    const target = convoFollowTop({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      lastTurnTop: lastTurn ? lastTurn.offsetTop : undefined,
    });
    if (target > el.scrollTop + 1) {
      const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
      programmaticUntilRef.current = Date.now() + 700;
      el.scrollTo({ top: target, behavior: reduced ? "auto" : "smooth" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, ...deps]);

  // Keep the latest answer visible when `.convo` shrinks (e.g., mobile keyboard opens).
  useEffect(() => {
    const el = convoRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let prevHeight = el.clientHeight;
    const ro = new ResizeObserver(() => {
      const nextHeight = el.clientHeight;
      if (nextHeight < prevHeight && pinnedRef.current) {
        programmaticUntilRef.current = Date.now() + 200;
        el.scrollTop = Math.max(0, el.scrollHeight - nextHeight);
        lastScrollTopRef.current = el.scrollTop;
      }
      prevHeight = nextHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [convoRef]);

  return { onScroll, onInspectClick, pinToBottom };
}

export const Dots = () => (
  <span className="dots" aria-label="thinking">
    <i />
    <i />
    <i />
  </span>
);

export function ThoughtBubbleIcon({ open }: { open?: boolean }) {
  return (
    <svg
      className="think-icon"
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path
        className="think-cloud"
        d="M8.5 16.5h7.2a4.3 4.3 0 0 0 .8-8.52A5.5 5.5 0 0 0 5.9 9.1a3.9 3.9 0 0 0 2.6 7.4Z"
        fill={open ? "currentColor" : "none"}
        fillOpacity={open ? 0.22 : 0}
      />
      <circle cx="6.2" cy="19.1" r="1.15" fill={open ? "currentColor" : "none"} fillOpacity={open ? 0.35 : 0} />
      <circle cx="3.8" cy="21.1" r="0.65" fill={open ? "currentColor" : "none"} fillOpacity={open ? 0.45 : 0} />
    </svg>
  );
}

export const SecretPill = ({ title, category }: { title: string; category?: TargetCategory }) => {
  const c = category ? categoryColor(category) : null;
  return (
    <a
      className="secret-pill"
      style={c ? { color: c, borderColor: `${c}66`, background: `${c}1a` } : undefined}
      href={wikiUrl(title)}
      target="_blank"
      rel="noopener"
      title={`${title} — Open on Wikipedia`}
    >
      {!category && (
        <span className="secret-pill-emoji" aria-hidden="true">
          🤫
        </span>
      )}
      <span className="secret-pill-title">{title}</span>
      <span className="out" style={c ? { color: c } : undefined} aria-hidden="true">
        ↗
      </span>
    </a>
  );
};

export const MysteryPill = ({ category }: { category: TargetCategory }) => {
  const c = categoryColor(category);
  return (
    <span className="mystery-pill" style={{ color: c, borderColor: `${c}66`, background: `${c}1a` }}>
      <span aria-hidden="true">🤫</span>
      <span>{category}</span>
    </span>
  );
};

export function WatchHeader({
  guesser,
  answerer,
  turns,
  result,
  secret,
  subnav,
  guarded,
  initialConfirming = false,
  onNavigate = navigate,
}: {
  guesser: string | WatchSide;
  answerer: string | WatchSide;
  turns: TurnView[];
  result: GameResult | null;
  secret: ReactNode;
  subnav?: ReactNode;
  guarded?: boolean;
  initialConfirming?: boolean;
  onNavigate?: (to: string) => void;
}) {
  const head = useRef<HTMLElement>(null);
  const ctxGuarded = useContext(LeaveGuardStateContext);
  const activeGuard = guarded ?? ctxGuarded;
  const [confirming, setConfirming] = useState(initialConfirming && activeGuard);

  useEffect(() => {
    if (!activeGuard) setConfirming(false);
  }, [activeGuard]);

  useEffect(() => {
    if (!confirming) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setConfirming(false);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (head.current && e.target instanceof Node && !head.current.contains(e.target)) {
        setConfirming(false);
      }
    };
    addEventListener("keydown", onKey);
    addEventListener("pointerdown", onPointerDown);
    return () => {
      removeEventListener("keydown", onKey);
      removeEventListener("pointerdown", onPointerDown);
    };
  }, [confirming]);

  const showConfirm = activeGuard && confirming;

  function onHomeClick(e: MouseEvent<HTMLAnchorElement>) {
    handleWordmarkClick(e, {
      guarded: activeGuard,
      onPrompt: () => setConfirming((open) => !open),
      onNavigate,
    });
  }

  function onConfirmLeave() {
    setConfirming(false);
    onNavigate("/");
  }

  const gSide: WatchSide = typeof guesser === "string" ? { role: "Guesser", label: guesser } : guesser;
  const aSide: WatchSide = typeof answerer === "string" ? { role: "Answerer", label: answerer } : answerer;
  const done = turns.filter((t) => t.answer !== null);
  const cells = stripCells(done, !!result);
  const st = headStatus(turns, result);

  return (
    <header ref={head} className="wh">
      {subnav && <div className="wh-subnav">{subnav}</div>}
      <div className="wh-top">
        <div className="wh-left">
          <a
            className={`home-btn ${showConfirm ? "on" : ""}`}
            href="/"
            aria-label="Home"
            title="Home"
            aria-expanded={activeGuard ? showConfirm : undefined}
            onClick={onHomeClick}
          >
            <HomeIcon />
          </a>
          <span className="wh-sep" aria-hidden="true" />
          <div className="wh-status">
            {st.kind === "playing" ? (
              <>
                <b className="wh-count">{st.left}</b> <span className="wh-unit">{questionsLeftLabel(st.left)}</span>
              </>
            ) : st.kind === "won" ? (
              <>
                <span className="ok">✓</span> <b className="wh-end">Got it in {st.turns}</b>
              </>
            ) : (
              <b className="wh-end">{st.text}</b>
            )}
          </div>
        </div>
        {secret && <div className="wh-secret">{secret}</div>}
      </div>
      {showConfirm && (
        <div className="leave-confirm rise" role="group" aria-label="Confirm leaving game">
          <span>Leave game?</span>
          <button type="button" className="btn small" onClick={() => setConfirming(false)}>
            Cancel
          </button>
          <button type="button" className="btn small danger" onClick={onConfirmLeave}>
            Leave
          </button>
        </div>
      )}
      <div className="strip">
        {cells.map((c, i) => (
          <div key={i} className={`cell c-${c}`} data-cell={c}>
            {c === "hit" ? "✓" : i + 1}
          </div>
        ))}
      </div>
      <div className="wh-sides">
        <div className="wh-side">
          {gSide.role && <div className="wh-role">{gSide.role}</div>}
          <div className="wh-model">{gSide.label}</div>
        </div>
        <div className="wh-side wh-a">
          {aSide.role && <div className="wh-role">{aSide.role}</div>}
          <div className="wh-model">{aSide.label}</div>
        </div>
      </div>
    </header>
  );
}

function Thought({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const sections = parseReasoning(text);
  return (
    <div className="thought rise">
      <div className="thought-role">Guesser's thinking</div>
      {(all ? sections : sections.slice(0, 1)).map((s, i) => (
        <section key={i}>
          {s.title && <b>{s.title}</b>}
          {s.paragraphs.map((p, j) => (
            <p key={j}>{p}</p>
          ))}
        </section>
      ))}
      {!all && sections.length > 1 && (
        <button type="button" className="more" onClick={() => setAll(true)}>
          {sections.length - 1} more
        </button>
      )}
    </div>
  );
}

const answerWord = (a: NonNullable<TurnView["answer"]>) => (a === "correct" ? "✓ Correct" : (ANSWER_TEXT[a] ?? a));

const RetryNote = ({ right }: { right?: boolean }) => <div className={`retry-note rise ${right ? "right" : ""}`}>Model is busy, trying again…</div>;

// One exchange: the guesser's message on the left, the answer aligned on the right,
// and independently expandable thinking (lavender) and article evidence (mint) below.
export function Turn({ t }: { t: TurnView }) {
  const [think, setThink] = useState(false);
  const [info, setInfo] = useState(false);
  // Lock the entry animation class on mount so an optimistic pending turn
  // never swaps classes or replays its animation when the answer arrives.
  const liftedOnMount = useRef(t.text !== null && t.pending === "answer").current;
  const thinking = think && !!t.thinking;
  const note = info && !!t.note;
  const detailsMode = thinking && note ? "both" : thinking ? "only-thought" : note ? "only-note" : null;

  return (
    <div className={`turn ${liftedOnMount ? "send-lift" : "rise"} ${t.text === null ? "turn-wait" : ""}`} data-turn={t.turn}>
      <div className="turn-num">{t.text === null ? "" : t.turn}</div>
      <div className="q-row">
        <div className={t.text === null ? "q-bubble wait" : "q-bubble"}>
          {t.text === null ? <Dots /> : t.kind === "guess" && !t.verbatim ? `Is it ${t.text}?` : t.text}
        </div>
        {t.thinking && (
          <button
            type="button"
            className={`think-btn ${think ? "on" : ""}`}
            data-think={t.turn}
            onClick={() => setThink(!think)}
            aria-label="Guesser's thinking"
            aria-expanded={think}
            title="Guesser's thinking"
          >
            <ThoughtBubbleIcon open={think} />
          </button>
        )}
      </div>
      {(t.answer || t.pending === "answer") && (
        <div className="ans-slot">
          {t.note && (
            <button
              type="button"
              className={`info-btn ${info ? "on" : ""}`}
              data-info={t.turn}
              onClick={() => setInfo(!info)}
              aria-label="From the article"
              aria-expanded={info}
              title="From the article"
            >
              i
            </button>
          )}
          {t.answer ? (
            <div key="a" className={`ans ans-${t.answer} pop`}>
              {answerWord(t.answer)}
            </div>
          ) : (
            <div key="w" className="ans wait">
              <Dots />
            </div>
          )}
        </div>
      )}
      {t.retrying && t.pending === "question" && <RetryNote />}
      {t.retrying && t.pending === "answer" && <RetryNote right />}
      {detailsMode && (
        <div className={`turn-details ${detailsMode}`}>
          {thinking && <Thought text={t.thinking!} />}
          {note && (
            <div className="ans-note rise">
              <div className="ans-note-role">From the article</div>
              <p>{t.note}</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// `recap.text` / `coaching.text` null means it's still coming.
export function EndCard({
  win,
  text,
  title,
  showWinTitle,
  subtitle,
  recap,
  coaching,
  children,
}: {
  win: boolean;
  text: string;
  title: string;
  showWinTitle?: boolean;
  subtitle?: string | null;
  recap?: { by?: string; heading?: string; text: string | null };
  coaching?: { heading: string; text: string | null };
  children?: ReactNode;
}) {
  const coachingParagraphs = coaching?.text
    ? coaching.text
        .split(/\n\s*\n/)
        .map((p) => p.trim())
        .filter(Boolean)
    : [];
  return (
    <motion.div className="end-card" initial={{ opacity: 0, scale: 0.85 }} animate={{ opacity: 1, scale: 1 }} transition={{ type: "spring", stiffness: 200, damping: 16 }}>
      <div className={`big ${win ? "win" : "lose"}`}>{text}</div>
      {!win && title && (
        <div className="it-was">
          It was{" "}
          <a href={wikiUrl(title)} target="_blank" rel="noopener">
            {title} ↗
          </a>
        </div>
      )}
      {win && showWinTitle && title && (
        <div className="it-was">
          <a href={wikiUrl(title)} target="_blank" rel="noopener">
            {title} ↗
          </a>
        </div>
      )}
      {subtitle && <div className="end-sub">{subtitle}</div>}
      {(recap || coaching) && (
        <div className="end-notes">
          {recap && (
            <section className="end-note">
              <div className="wh-role">{recap.heading ?? `${recap.by} looks back`}</div>
              {recap.text === null ? <Dots /> : <p className="rise">{recap.text}</p>}
            </section>
          )}
          {coaching && (
            <section className="end-note">
              <div className="wh-role">{coaching.heading}</div>
              {coaching.text === null ? (
                <Dots />
              ) : (
                coachingParagraphs.map((p, i) => (
                  <p key={i} className="rise">
                    {p}
                  </p>
                ))
              )}
            </section>
          )}
        </div>
      )}
      {children}
    </motion.div>
  );
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const MAX_REPORT = 1000;

export const reportTurnLabel = (t: TurnView) =>
  `${t.turn} · ${clip(t.kind === "guess" && !t.verbatim ? `Is it ${t.text}?` : t.text!, 70)} → ${answerWord(t.answer!)}`;

// Below the conversation: flag a wrong answer or note. The game carries on underneath.
export function ReportError({ gameId, turns }: { gameId: string; turns: TurnView[] }) {
  const [state, setState] = useState<"closed" | "open" | "sending" | "sent">("closed");
  const [turn, setTurn] = useState("whole");
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const sentAtTurns = useRef<number | null>(null);
  const answered = turns.filter((t) => t.answer !== null && t.text !== null);

  useEffect(() => {
    if (state === "open") {
      box.current?.focus({ preventScroll: true });
      formRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [state === "open"]);

  // In a live game, once another turn lands after a submitted report, let the
  // player flag a later turn without reloading the page.
  useEffect(() => {
    if (state === "sent" && sentAtTurns.current !== null && answered.length > sentAtTurns.current) {
      sentAtTurns.current = null;
      setText("");
      setState("closed");
    }
  }, [state, answered.length]);

  const open = () => {
    const last = answered.at(-1);
    setTurn(last ? String(last.turn) : "whole");
    setState("open");
  };

  if (state === "sent") {
    return (
      <p className="report-done">
        <span className="report-done-ok" aria-hidden="true">
          ✓
        </span>
        Thanks, noted.
      </p>
    );
  }
  if (state === "closed") {
    return (
      <button type="button" className="report-link" onClick={open}>
        Report an error
      </button>
    );
  }

  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    setState("sending");
    setError(null);
    const r = await sendReport(gameId, turn === "whole" ? null : Number(turn), text.trim());
    if ("ok" in r) {
      sentAtTurns.current = answered.length;
      setState("sent");
    } else {
      setError(r.message);
      setState("open");
    }
  }

  return (
    <form ref={formRef} className="report rise" onSubmit={send}>
      <div className="report-head">Report an error</div>
      <select value={turn} onChange={(e) => setTurn(e.target.value)} aria-label="Turn">
        {answered.map((t) => (
          <option key={t.turn} value={t.turn}>
            {reportTurnLabel(t)}
          </option>
        ))}
        <option value="whole">Whole game</option>
      </select>
      <textarea ref={box} value={text} onChange={(e) => setText(e.target.value)} placeholder="What's wrong?" maxLength={MAX_REPORT} rows={2} required />
      {error && <p className="report-error">{error}</p>}
      <div className="report-actions">
        <button type="button" className="btn small" onClick={() => setState("closed")} disabled={state === "sending"}>
          Cancel
        </button>
        <button type="submit" className="btn small primary" disabled={state === "sending" || !text.trim()}>
          Send
        </button>
      </div>
    </form>
  );
}
