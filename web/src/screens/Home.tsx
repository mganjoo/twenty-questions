import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useState, type ReactNode } from "react";
import { CATEGORIES, type Category } from "../../../src/engine/types";
import { CATEGORY_COLORS } from "../ui";

// Where each pill sits. Wide screens put them around the box; narrow ones split them above and below.
// `tilt` is the resting angle; `dx`/`dy` nudge it off the cluster's line so the scatter looks loose.
const SPOTS: Record<Category, { wide: "top" | "left" | "right" | "bottom"; narrow: "top" | "bottom"; tilt: number; dx: number; dy: number }> = {
  person: { wide: "top", narrow: "top", tilt: -9, dx: -10, dy: 8 },
  "fictional character": { wide: "top", narrow: "top", tilt: 6, dx: 6, dy: -6 },
  animal: { wide: "top", narrow: "top", tilt: -4, dx: 0, dy: 12 },
  country: { wide: "top", narrow: "top", tilt: 11, dx: 14, dy: -2 },
  city: { wide: "left", narrow: "top", tilt: -12, dx: 0, dy: 4 },
  "natural landmark": { wide: "right", narrow: "bottom", tilt: 10, dx: 0, dy: -4 },
  "building or monument": { wide: "bottom", narrow: "bottom", tilt: 7, dx: -12, dy: -8 },
  "object or invention": { wide: "bottom", narrow: "bottom", tilt: -10, dx: 4, dy: 6 },
  "food or dish": { wide: "bottom", narrow: "bottom", tilt: 4, dx: 10, dy: -10 },
  "creative work": { wide: "bottom", narrow: "bottom", tilt: -7, dx: -4, dy: 4 },
};

const REACH = 7; // px a pill may wander from its spot
const SWAY = 4; // degrees of extra rotation

function useNarrow() {
  const q = "(max-width: 640px)";
  const [narrow, setNarrow] = useState(() => matchMedia(q).matches);
  useEffect(() => {
    const m = matchMedia(q);
    const on = () => setNarrow(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return narrow;
}

const clamp = (v: number, r: number) => Math.max(-r, Math.min(r, v));
const step = () => (Math.random() - 0.5) * 2;

function Floater({ category, still }: { category: Category; still: boolean }) {
  const { tilt, dx, dy } = SPOTS[category];
  const [at, setAt] = useState({ x: 0, y: 0, r: 0, t: 2 });
  const wander = () =>
    setAt((p) => ({
      x: clamp(p.x + step() * 5, REACH),
      y: clamp(p.y + step() * 5, REACH),
      r: clamp(p.r + step() * 2, SWAY),
      t: 1.6 + Math.random() * 2.2,
    }));
  // Kick off each walk at a different moment so the pills never move together.
  useEffect(() => {
    if (still) return;
    const t = setTimeout(wander, Math.random() * 1200);
    return () => clearTimeout(t);
  }, [still]);
  const c = CATEGORY_COLORS[category];
  return (
    <motion.span
      className="cat-pill floater"
      style={{ color: c, borderColor: `${c}66`, background: `${c}1a`, marginLeft: dx, marginTop: dy }}
      initial={{ rotate: tilt }}
      animate={still ? { x: 0, y: 0, rotate: tilt } : { x: at.x, y: at.y, rotate: tilt + at.r }}
      transition={{ duration: still ? 0 : at.t, ease: "easeInOut" }}
      onAnimationComplete={() => !still && wander()}
    >
      {category}
    </motion.span>
  );
}

function Cluster({ slot, cats, still, className }: { slot: string; cats: Category[]; still: boolean; className?: string }) {
  return (
    <div className={`cluster cluster-${slot} ${className ?? ""}`}>
      {cats.map((c) => (
        <Floater key={c} category={c} still={still} />
      ))}
    </div>
  );
}

export function Home({ children, results }: { children: ReactNode; results: ReactNode | null }) {
  const narrow = useNarrow();
  const still = !!useReducedMotion();
  const searching = results !== null;
  const where = (slot: string) => CATEGORIES.filter((c) => (narrow ? SPOTS[c].narrow : SPOTS[c].wide) === slot);

  return (
    <>
      <div className={`hero home ${searching ? "searching" : ""}`}>
        <AnimatePresence initial={false}>
          {!searching && (
            <motion.div
              key="intro"
              className="intro"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.3 }}
            >
              <motion.div
                className="logo"
                initial={{ scale: 0.6, opacity: 0, rotate: -6 }}
                animate={{ scale: 1, opacity: 1, rotate: 0 }}
                transition={{ type: "spring", stiffness: 160, damping: 14 }}
              >
                20
                <motion.span
                  className="logo-q"
                  animate={{ y: [0, -14, 0], rotate: [0, 10, -6, 0] }}
                  transition={{ duration: 2.6, repeat: Infinity, ease: "easeInOut" }}
                >
                  ?
                </motion.span>
              </motion.div>
              <p className="premise">Can the bot be stumped in 20 Questions?</p>
            </motion.div>
          )}
        </AnimatePresence>
        <motion.div className="stage" layout transition={{ duration: 0.3 }}>
          <Cluster slot="top" cats={where("top")} still={still} />
          {!narrow && <Cluster slot="left" cats={where("left")} still={still} />}
          <div className="stage-box">{children}</div>
          {!narrow && <Cluster slot="right" cats={where("right")} still={still} />}
          <AnimatePresence initial={false}>
            {!searching && (
              <motion.div key="bottom" className="cluster-wrap" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }}>
                <Cluster slot="bottom" cats={where("bottom")} still={still} />
              </motion.div>
            )}
          </AnimatePresence>
        </motion.div>
        {results}
      </div>
      <p className="saved-note">Every game is saved. Nothing that identifies you is.</p>
    </>
  );
}
