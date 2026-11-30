import { AnimatePresence, motion } from "motion/react";
import { useMemo, useState } from "react";
import { ANSWER_TEXT, MAX_TURNS, type Answer } from "../../src/engine/rules";
import { CATEGORIES, type Category, type GameEvent } from "../../src/engine/types";
import { parseReasoning } from "./reasoning";

export const CATEGORY_COLORS: Record<Category, string> = {
  animal: "#3fe0a0",
  "creative work": "#a3e635",
  "fictional character": "#b98cff",
  food: "#ff6b6b",
  person: "#ff8bd0",
  place: "#1fb6ff",
};

/** Grey for categories games were stored with before the current six. */
export const OLD_CATEGORY_COLOR = "#9aa3b5";

export const categoryColor = (c: string): string => (CATEGORIES as readonly string[]).includes(c) ? CATEGORY_COLORS[c as Category] : OLD_CATEGORY_COLOR;

// Names from before categories were singular.
const LEGACY_NAMES: Record<string, string> = {
  "real people": "person",
  "fictional characters": "fictional character",
  "animals": "animal",
  "countries": "country",
  "cities": "city",
  "natural landmarks": "natural landmark",
  "buildings & monuments": "building or monument",
  "objects & inventions": "object or invention",
  "foods & dishes": "food or dish",
  "creative works": "creative work",
};

/** A stored category as it should read; old ones are shown as stored. */
export const categoryLabel = (c: string): string => LEGACY_NAMES[c] ?? c;

export function CategoryPill({ category }: { category: string | null | undefined }) {
  if (category === undefined) return <motion.span className="cat-pill loading" animate={{ opacity: [0.3, 0.7, 0.3] }} transition={{ duration: 1.2, repeat: Infinity }} />;
  if (category === null) return <span className="cat-pill unsupported">unsupported</span>;
  const c = categoryColor(category);
  return (
    <motion.span className="cat-pill" style={{ color: c, borderColor: `${c}66`, background: `${c}1a` }} initial={{ scale: 0.6, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}>
      {categoryLabel(category)}
    </motion.span>
  );
}

export function Sky() {
  const blobs = [
    { c: "#5b3cff", x: "60%", y: "-10%", d: 26 },
    { c: "#ff4fb3", x: "-15%", y: "55%", d: 32 },
    { c: "#1fb6ff", x: "70%", y: "70%", d: 38 },
  ];
  return (
    <div className="sky">
      {blobs.map((b) => (
        <motion.div
          key={b.c}
          className="blob"
          style={{ background: b.c, left: b.x, top: b.y }}
          animate={{ x: [0, 60, -40, 0], y: [0, -50, 30, 0], scale: [1, 1.1, 0.95, 1] }}
          transition={{ duration: b.d, repeat: Infinity, ease: "easeInOut" }}
        />
      ))}
    </div>
  );
}

export function TurnTrack({ used, won }: { used: number; won?: boolean }) {
  return (
    <div className="track">
      {Array.from({ length: MAX_TURNS }, (_, i) => (
        <motion.div
          key={i}
          className="pip"
          animate={{
            background: i < used ? (won && i === used - 1 ? "#3fe0a0" : i >= 15 ? "#ff8bd0" : "#7c6cff") : "rgba(255,255,255,0.1)",
            scaleY: i === used - 1 ? [1, 1.9, 1] : 1,
          }}
          transition={{ duration: 0.4 }}
        />
      ))}
    </div>
  );
}

export const AnswerStamp = ({ a }: { a: Answer }) => (
  <motion.div
    className={`stamp a-${a}`}
    initial={{ scale: 2.2, opacity: 0, rotate: -12 }}
    animate={{ scale: 1, opacity: 1, rotate: 0 }}
    transition={{ type: "spring", stiffness: 420, damping: 18 }}
  >
    {ANSWER_TEXT[a] ?? a.replace(/_/g, " ")}
  </motion.div>
);

export function Thinking() {
  return (
    <motion.div className="thinking" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
      {[0, 1, 2].map((i) => (
        <motion.span key={i} animate={{ y: [0, -7, 0], opacity: [0.4, 1, 0.4] }} transition={{ duration: 0.9, repeat: Infinity, delay: i * 0.15 }} />
      ))}
    </motion.div>
  );
}

function Reasoning({ text }: { text: string }) {
  return (
    <div className="note-block">
      {parseReasoning(text).map((section, i) => (
        <div key={i} className="note-section">
          {section.title && <div className="note-title">{section.title}</div>}
          {section.paragraphs.map((para, j) => (
            <p key={j}>{para}</p>
          ))}
        </div>
      ))}
    </div>
  );
}

const Brain = () => <span style={{ fontSize: 14 }}>💭</span>;

// showReason puts the answerer's reason under the exchange instead of behind the 💭 toggle.
export function Exchange({ e, showNotes, showReason }: { e: GameEvent; showNotes?: boolean; showReason?: boolean }) {
  const [open, setOpen] = useState(false);
  if (e.type === "nudge") return null;
  const note = e.type === "question" ? e.reason : "";
  const thinking = e.guesserReasoning;
  return (
    <motion.div layout initial={{ opacity: 0, y: 18 }} animate={{ opacity: 1, y: 0 }} transition={{ type: "spring", stiffness: 260, damping: 26 }}>
      <div className="exchange">
        <div className="turn-no">{e.turn}</div>
        <div className={`bubble ${e.type === "guess" ? "guess" : ""}`}>{e.type === "question" ? e.question : e.guess}</div>
        {e.type === "question" ? (
          <AnswerStamp a={e.answer} />
        ) : (
          <motion.div className={`stamp ${e.correct ? "a-yes" : "a-no"}`} initial={{ rotateY: 90 }} animate={{ rotateY: 0 }} transition={{ duration: 0.45 }}>
            {e.correct ? "✓" : "✗"}
          </motion.div>
        )}
        {thinking || (showNotes && note) ? (
          <button className={`icon-btn ${open ? "on" : ""}`} onClick={() => setOpen(!open)} aria-label="reasoning">
            <Brain />
          </button>
        ) : (
          <div style={{ width: 30 }} />
        )}
      </div>
      {showReason && note && <div className="reason">{note}</div>}
      <AnimatePresence>
        {open && (
          <motion.div className="note" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }}>
            {thinking && <Reasoning text={thinking} />}
            {showNotes && note && (
              <div className="note-block">
                <div className="note-label">📖 Answerer</div>
                <p>{note}</p>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

export function Confetti() {
  const bits = useMemo(
    () =>
      Array.from({ length: 70 }, (_, i) => ({
        left: Math.random() * 100,
        delay: Math.random() * 0.6,
        dur: 2.2 + Math.random() * 1.8,
        rot: Math.random() * 720 - 360,
        color: ["#3fe0a0", "#7c6cff", "#ff8bd0", "#ffc65c", "#1fb6ff"][i % 5],
      })),
    [],
  );
  return (
    <div className="confetti">
      {bits.map((b, i) => (
        <motion.i
          key={i}
          style={{ left: `${b.left}%`, background: b.color }}
          initial={{ y: -20, rotate: 0, opacity: 1 }}
          animate={{ y: "110vh", rotate: b.rot, opacity: [1, 1, 0] }}
          transition={{ duration: b.dur, delay: b.delay, ease: "easeIn" }}
        />
      ))}
    </div>
  );
}

export const Back = ({ to = "#/" }: { to?: string }) => (
  <a className="back" href={to}>
    ← Back
  </a>
);
