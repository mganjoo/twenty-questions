import { motion } from "motion/react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ANSWER_TEXT } from "../../src/engine/rules";
import { headStatus, sendReport, stripCells, wikiUrl, type TurnView, type WatchSide } from "./lib/watch";
import type { GameResult, TargetCategory } from "../../src/engine/types";
import { parseReasoning } from "./reasoning";
import { categoryColor } from "./ui";

export const Dots = () => (
  <span className="dots" aria-label="thinking">
    <i />
    <i />
    <i />
  </span>
);

export const SecretPill = ({ title, category }: { title: string; category?: TargetCategory }) => {
  const c = category ? categoryColor(category) : null;
  return (
    <a
      className="secret-pill"
      style={c ? { color: c, borderColor: `${c}66`, background: `${c}1a` } : undefined}
      href={wikiUrl(title)}
      target="_blank"
      rel="noopener"
      title="Open on Wikipedia"
    >
      {!category && "🤫 "}
      {title}{" "}
      <span className="out" style={c ? { color: c } : undefined}>
        ↗
      </span>
    </a>
  );
};

export const MysteryPill = ({ category }: { category: TargetCategory }) => {
  const c = categoryColor(category);
  return (
    <span className="mystery-pill" style={{ color: c, borderColor: `${c}66`, background: `${c}1a` }}>
      🤫 {category}
    </span>
  );
};

const MOBILE = "(max-width: 640px)";

// On a phone the full header takes ~115px, so once the conversation starts
// scrolling under it, it shrinks to the strip and the count.
function useCompact(head: React.RefObject<HTMLElement | null>) {
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    const el = head.current;
    if (!el) return;
    const mq = matchMedia(MOBILE);
    const on = () => {
      const top = el.parentElement!.getBoundingClientRect().top + scrollY;
      setCompact(mq.matches && scrollY > top + el.offsetHeight);
    };
    on();
    addEventListener("scroll", on, { passive: true });
    mq.addEventListener("change", on);
    return () => {
      removeEventListener("scroll", on);
      mq.removeEventListener("change", on);
    };
  }, [head]);
  return compact;
}

// The header floats a few px below the viewport top with rounded corners, so whatever
// scrolls past it would show in that gap. Fade the content below the header out
// above the header's rounded top instead of trying to paint over the animated sky.
export function peekMask(headTop: number, radius: number, elTop: number): string | null {
  const cut = headTop + radius - elTop;
  return cut > 0 ? `linear-gradient(to bottom, transparent ${cut}px, #000 ${cut + 8}px)` : null;
}

function usePeekMask(head: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = head.current;
    if (!el) return;
    let frame = 0;
    const apply = () => {
      frame = 0;
      const h = el.getBoundingClientRect();
      const radius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
      for (let sib = el.nextElementSibling; sib; sib = sib.nextElementSibling) {
        if (!(sib instanceof HTMLElement) || getComputedStyle(sib).position === "fixed") continue;
        const m = peekMask(h.top, radius, sib.getBoundingClientRect().top) ?? "";
        sib.style.setProperty("mask-image", m);
        sib.style.setProperty("-webkit-mask-image", m);
      }
    };
    const on = () => {
      if (!frame) frame = requestAnimationFrame(apply);
    };
    apply();
    addEventListener("scroll", on, { passive: true });
    addEventListener("resize", on);
    return () => {
      cancelAnimationFrame(frame);
      removeEventListener("scroll", on);
      removeEventListener("resize", on);
    };
  });
}

export function WatchHeader({
  guesser,
  answerer,
  turns,
  result,
  secret,
}: {
  guesser: string | WatchSide;
  answerer: string | WatchSide;
  turns: TurnView[];
  result: GameResult | null;
  secret: ReactNode;
}) {
  const head = useRef<HTMLElement>(null);
  const full = useRef(0);
  const compact = useCompact(head);
  usePeekMask(head);
  // Keep the header's footprint when it shrinks, so the conversation doesn't jump up.
  useLayoutEffect(() => {
    const el = head.current;
    if (!el) return;
    el.style.marginBottom = "";
    if (!compact) full.current = el.offsetHeight;
    else el.style.marginBottom = `${parseFloat(getComputedStyle(el).marginBottom) + Math.max(0, full.current - el.offsetHeight)}px`;
  });

  const gSide: WatchSide = typeof guesser === "string" ? { role: "Guesser", label: guesser } : guesser;
  const aSide: WatchSide = typeof answerer === "string" ? { role: "Answerer", label: answerer } : answerer;
  const done = turns.filter((t) => t.answer !== null);
  const cells = stripCells(done, !!result);
  const st = headStatus(turns, result);
  return (
    <header ref={head} className={`wh ${compact ? "compact" : ""}`}>
      <div className="wh-sides">
        <div>
          {gSide.role && <div className="wh-role">{gSide.role}</div>}
          <div className="wh-model">{gSide.label}</div>
        </div>
        <div className="wh-a">
          {aSide.role && <div className="wh-role">{aSide.role}</div>}
          <div className="wh-model">{aSide.label}</div>
        </div>
      </div>
      <div className="strip">
        {cells.map((c, i) => (
          <div key={i} className={`cell c-${c}`} data-cell={c}>
            {c === "hit" ? "✓" : i + 1}
          </div>
        ))}
      </div>
      <div className="wh-under">
        <div className="wh-status">
          {st.kind === "playing" ? (
            <>
              <b>{st.left} left</b> of 20
            </>
          ) : st.kind === "won" ? (
            <>
              <span className="ok">✓</span> <b>Got it in {st.turns}</b>
            </>
          ) : (
            <b>{st.text}</b>
          )}
        </div>
        <div className="wh-secret">{secret}</div>
      </div>
    </header>
  );
}

function Thought({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const sections = parseReasoning(text);
  return (
    <div className="thought rise">
      {(all ? sections : sections.slice(0, 1)).map((s, i) => (
        <section key={i}>
          {s.title && <b>{s.title}</b>}
          {s.paragraphs.map((p, j) => (
            <p key={j}>{p}</p>
          ))}
        </section>
      ))}
      {!all && sections.length > 1 && (
        <button className="more" onClick={() => setAll(true)}>
          {sections.length - 1} more
        </button>
      )}
    </div>
  );
}

const answerWord = (a: NonNullable<TurnView["answer"]>) => (a === "correct" ? "✓ Correct" : (ANSWER_TEXT[a] ?? a));

const RetryNote = ({ right }: { right?: boolean }) => <div className={`retry-note rise ${right ? "right" : ""}`}>Model is busy, trying again…</div>;

// One exchange: the guesser's message on the left, the answer on the right.
export function Turn({ t }: { t: TurnView }) {
  const [think, setThink] = useState(false);
  const [info, setInfo] = useState(false);
  // Lock the entry animation class on mount so an optimistic pending turn
  // never swaps classes or replays its animation when the answer arrives.
  const liftedOnMount = useRef(t.text !== null && t.pending === "answer").current;
  const thinking = think && !!t.thinking;
  const note = info && !!t.note;
  return (
    <div className={`turn ${liftedOnMount ? "send-lift" : "rise"} ${thinking ? "open" : ""}`} data-turn={t.turn}>
      <div className="turn-num">{t.text === null ? "" : t.turn}</div>
      <div className="q-row">
        <div className={t.text === null ? "q-bubble wait" : "q-bubble"}>
          {t.text === null ? <Dots /> : t.kind === "guess" && !t.verbatim ? `Is it ${t.text}?` : t.text}
        </div>
        {t.thinking && (
          <button className={`think-btn ${think ? "on" : ""}`} data-think={t.turn} onClick={() => setThink(!think)} aria-label="Guesser's thinking" title="Guesser's thinking">
            💭
          </button>
        )}
      </div>
      {t.retrying && t.pending === "question" && <RetryNote />}
      {thinking && <Thought text={t.thinking!} />}
      {(t.answer || t.pending === "answer") && (
        <div className="ans-slot">
          {t.note && (
            <button className={`info-btn ${info ? "on" : ""}`} data-info={t.turn} onClick={() => setInfo(!info)} aria-label="From the article" title="From the article">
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
      {t.retrying && t.pending === "answer" && <RetryNote right />}
      {note && (
        <div className="ans-note rise">
          <div className="ans-note-role">From the article</div>
          {t.note}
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
      <textarea ref={box} value={text} onChange={(e) => setText(e.target.value)} placeholder="What's wrong?" maxLength={MAX_REPORT} rows={3} required />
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
