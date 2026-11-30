import { motion } from "motion/react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ANSWER_TEXT } from "../../src/engine/rules";
import { headStatus, stripCells, wikiUrl, type TurnView } from "./lib/watch";
import type { GameResult } from "../../src/engine/types";
import { parseReasoning } from "./reasoning";

export const Dots = () => (
  <span className="dots" aria-label="thinking">
    <i />
    <i />
    <i />
  </span>
);

export const SecretPill = ({ title }: { title: string }) => (
  <a className="secret-pill" href={wikiUrl(title)} target="_blank" rel="noopener" title="Open on Wikipedia">
    🤫 {title} <span className="out">↗</span>
  </a>
);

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

export function WatchHeader({ guesser, answerer, turns, result, secret }: { guesser: string; answerer: string; turns: TurnView[]; result: GameResult | null; secret: ReactNode }) {
  const head = useRef<HTMLElement>(null);
  const full = useRef(0);
  const compact = useCompact(head);
  // Keep the header's footprint when it shrinks, so the conversation doesn't jump up.
  useLayoutEffect(() => {
    const el = head.current;
    if (!el) return;
    el.style.marginBottom = "";
    if (!compact) full.current = el.offsetHeight;
    else el.style.marginBottom = `${parseFloat(getComputedStyle(el).marginBottom) + Math.max(0, full.current - el.offsetHeight)}px`;
  });

  const done = turns.filter((t) => t.answer !== null);
  const cells = stripCells(done, !!result);
  const st = headStatus(turns, result);
  const wrong = st.kind !== "over" && st.wrong ? (
    <>
      {" · "}
      <span className="x">✗</span> {st.wrong} wrong
    </>
  ) : null;
  return (
    <header ref={head} className={`wh ${compact ? "compact" : ""}`}>
      <div className="wh-sides">
        <div>
          <div className="wh-role">Guesser</div>
          <div className="wh-model">{guesser}</div>
        </div>
        <div className="wh-a">
          <div className="wh-role">Answerer</div>
          <div className="wh-model">{answerer}</div>
        </div>
      </div>
      <div className="strip">
        {cells.map((c, i) => (
          <div key={i} className={`cell c-${c}`} data-cell={c}>
            {c === "hit" ? "✓" : c === "miss" ? "✗" : i + 1}
          </div>
        ))}
      </div>
      <div className="wh-under">
        <div className="wh-status">
          {st.kind === "playing" ? (
            <>
              <b>{st.left} left</b> of 20{wrong}
            </>
          ) : st.kind === "won" ? (
            <>
              <span className="ok">✓</span> <b>Got it in {st.turns}</b>
              {wrong}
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

const answerWord = (a: NonNullable<TurnView["answer"]>) => (a === "correct" ? "✓ Correct" : a === "wrong" ? "✗ Wrong" : (ANSWER_TEXT[a] ?? a));

// One exchange: the guesser's message on the left, the answer on the right.
// `reasons` shows the answerer's own justification under the answer (replays).
export function Turn({ t, reasons }: { t: TurnView; reasons?: boolean }) {
  const [think, setThink] = useState(false);
  const [info, setInfo] = useState(false);
  const thinking = think && !!t.thinking;
  const note = info && !!t.note;
  const reason = reasons && t.reason;
  return (
    <div className={`turn rise ${thinking ? "open" : ""}`} data-turn={t.turn}>
      <div className="turn-num">{t.text === null ? "" : t.turn}</div>
      <div className="q-row">
        <div className={`q-bubble ${t.kind === "guess" ? "guess" : ""} ${t.text === null ? "wait" : ""}`}>
          {t.text === null ? (
            <Dots />
          ) : t.kind === "guess" ? (
            <>
              Is it <b>{t.text}</b>?
            </>
          ) : (
            t.text
          )}
        </div>
        {t.thinking && (
          <button className={`think-btn ${think ? "on" : ""}`} data-think={t.turn} onClick={() => setThink(!think)} aria-label="Guesser's thinking" title="Guesser's thinking">
            💭
          </button>
        )}
      </div>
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
      {(note || reason) && (
        <div className={`ans-note rise ${note && reason ? "both" : ""}`}>
          {note && (
            <div>
              <div className="ans-note-role">From the article</div>
              {t.note}
            </div>
          )}
          {reason && (
            <div>
              <div className="ans-note-role">Answerer</div>
              {t.reason}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function EndCard({ win, text, title, recap, children }: { win: boolean; text: string; title: string; recap?: { by: string; text: string }; children?: ReactNode }) {
  return (
    <motion.div className="end-card" initial={{ opacity: 0, scale: 0.85 }} animate={{ opacity: 1, scale: 1 }} transition={{ type: "spring", stiffness: 200, damping: 16 }}>
      <div className={`big ${win ? "win" : "lose"}`}>{text}</div>
      {!win && (
        <div className="it-was">
          It was{" "}
          <a href={wikiUrl(title)} target="_blank" rel="noopener">
            {title} ↗
          </a>
        </div>
      )}
      {recap && (
        <div className="recap">
          <div className="wh-role">{recap.by} looks back</div>
          <p>{recap.text}</p>
        </div>
      )}
      {children}
    </motion.div>
  );
}
