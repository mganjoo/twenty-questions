import { AnimatePresence, LayoutGroup, MotionConfig, motion } from "motion/react";
import { useEffect, useRef, type ReactNode } from "react";
import type { Category } from "../../../src/engine/types";
import { ALPHABETICAL } from "../lib/categories";
import type { HomeMode } from "../lib/homeRoute";
import { CATEGORY_COLORS } from "../ui";

// Resting angle of each tile, in alphabetical order (gentler on wider multi-word labels).
const TILT = [-6, 3.5, -2.5, 6, -4.5, 3, -6, 4, -2.5, 5];
const tilt = (c: Category) => TILT[ALPHABETICAL.indexOf(c)] ?? 0;
const MOVE = { duration: 0.3, ease: [0.2, 0.85, 0.25, 1.08] as const };

// The outer button is the shared element that floats between spots; the inner span holds the tilt,
// which straightens on hover, and the pill itself drifts with a CSS animation that hover pauses in place.
function Tile({ category, from, onClick, picked }: { category: Category; from: number; onClick: () => void; picked?: boolean }) {
  const c = CATEGORY_COLORS[category];
  const rest = picked ? 0 : tilt(category);
  return (
    <motion.button
      type="button"
      layoutId={`cat-${category}`}
      transition={MOVE}
      className={`tile-slot ${picked ? "picked-tile" : ""}`}
      aria-label={picked ? `Clear ${category}` : undefined}
      onClick={onClick}
      initial="from"
      animate="rest"
      whileHover={picked ? undefined : "hover"}
      whileFocus={picked ? undefined : "hover"}
    >
      <motion.span
        className="tile-tilt"
        variants={{ from: { rotate: from, scale: 1 }, rest: { rotate: rest, scale: 1 }, hover: { rotate: 0, scale: 1.08 } }}
        // The picked tile doesn't hover, so it runs its own mount animation. Inheriting it isn't enough:
        // in a production build the shared-layout swap leaves the inherited one unplayed and the pill tilted.
        initial={picked ? "from" : undefined}
        animate={picked ? "rest" : undefined}
        transition={{ duration: 0.22, ease: [0.2, 0.8, 0.2, 1] }}
      >
        <span
          className="tile"
          style={
            picked
              ? { color: c, borderColor: `${c}aa`, background: `${c}26`, boxShadow: `0 0 0 6px ${c}14, 0 14px 44px rgba(0,0,0,.4)` }
              : { color: c, borderColor: `${c}66`, background: `${c}1a` }
          }
        >
          {category}
          {picked && (
            <span className="tile-x" aria-hidden="true">
              ×
            </span>
          )}
        </span>
      </motion.span>
    </motion.button>
  );
}

const MODES: ReadonlyArray<{ id: HomeMode; label: string }> = [
  { id: "human", label: "Me" },
  { id: "ai", label: "AI" },
];

/**
 * Category-first Home. With nothing picked, every tile sits under "Pick a category".
 * Picking one floats it up under the tagline with `children` (search, models, results) below it,
 * and the rest drop to a smaller cloud at the bottom.
 */
export function Home({
  mode = "human",
  onMode,
  picked,
  onPick,
  searching,
  resume,
  children,
}: {
  mode?: HomeMode;
  onMode?: (m: HomeMode) => void;
  picked: Category | null;
  onPick: (c: Category | null) => void;
  searching: boolean;
  /** A link back to an unfinished game, shown above the logo. */
  resume?: ReactNode;
  children: ReactNode;
}) {
  // A tile coming down from the top spot starts upright and tilts on the way.
  const last = useRef<Category | null>(picked);
  useEffect(() => {
    last.current = picked;
  }, [picked]);
  const was = last.current;
  const from = (c: Category) => (c === was ? 0 : tilt(c));
  const cloud = picked ? ALPHABETICAL.filter((c) => c !== picked) : ALPHABETICAL;

  return (
    <MotionConfig reducedMotion="user">
      <div className={`hero home ${searching ? "searching" : ""} ${picked ? "has-pick" : ""}`}>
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
              {resume}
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
              <p className="premise">{mode === "human" ? "Can you guess it?" : "Can AI guess it?"}</p>
              <p className="howto">
                {mode === "human"
                  ? "AI picks a secret thing, and you get 20 yes/no questions to narrow it down."
                  : "You pick a secret thing, and AI gets 20 yes/no questions to narrow it down."}
              </p>
              {onMode && (
                <div className="mode-row">
                  <span className="mode-heading" aria-hidden="true">
                    Who guesses?
                  </span>
                  <div className="mode-toggle" role="tablist" aria-label="Who guesses?">
                    {MODES.map((m) => {
                      const active = mode === m.id;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          className={`mode-btn ${active ? "on" : ""}`}
                          onClick={() => !active && onMode(m.id)}
                        >
                          {active && <motion.span layoutId="mode-pill" className="mode-pill" transition={{ type: "spring", stiffness: 420, damping: 32 }} />}
                          <span className="mode-label">{m.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>
        <LayoutGroup>
          {picked ? (
            <motion.div layout="position" transition={MOVE} className="picked">
              <Tile key={picked} category={picked} from={from(picked)} picked onClick={() => onPick(null)} />
            </motion.div>
          ) : (
            <motion.p layout="position" transition={MOVE} className="pick-hint">
              Pick a category
            </motion.p>
          )}
          <AnimatePresence mode="popLayout" initial={false}>
            {picked && (
              <motion.div
                key="controls"
                className="controls"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, transition: { duration: 0.15 } }}
                transition={{ duration: 0.3, ease: [0.2, 0.8, 0.2, 1] }}
              >
                {children}
              </motion.div>
            )}
          </AnimatePresence>
          {picked && (
            <motion.h2 layout="position" transition={MOVE} className="others-head">
              Other categories
            </motion.h2>
          )}
          <div className={`cloud ${picked ? "cloud-small" : ""}`}>
            {cloud.map((c) => (
              <Tile key={c} category={c} from={from(c)} onClick={() => onPick(c)} />
            ))}
          </div>
        </LayoutGroup>
      </div>
    </MotionConfig>
  );
}
