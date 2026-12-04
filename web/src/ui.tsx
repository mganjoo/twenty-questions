import { motion } from "motion/react";
import { useMemo, type AnchorHTMLAttributes } from "react";
import { follow } from "./lib/nav";
import { CATEGORIES, type Category } from "../../src/engine/types";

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

export function Thinking() {
  return (
    <motion.div className="thinking" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
      {[0, 1, 2].map((i) => (
        <motion.span key={i} animate={{ y: [0, -7, 0], opacity: [0.4, 1, 0.4] }} transition={{ duration: 0.9, repeat: Infinity, delay: i * 0.15 }} />
      ))}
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

/** An in-app link: navigates without a page load, but cmd/ctrl-click still opens a new tab. `onClick` runs only for in-page moves. */
export const Link = ({ onClick, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
  <a {...props} onClick={(e) => follow(e) && onClick?.(e)} />
);

export const Back = ({ to = "/" }: { to?: string }) => (
  <Link className="back" href={to}>
    ← Back
  </Link>
);

export const GITHUB_REPO_URL = "https://github.com/mganjoo/twenty-questions";

const GitHubMark = () => (
  <svg width="17" height="17" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
    <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8" />
  </svg>
);

export function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="site-footer-by">
        <span className="site-footer-label">Built by</span>{" "}
        <span className="site-footer-name">Milind Ganjoo</span>
      </div>
      <a className="site-footer-link" href={GITHUB_REPO_URL} target="_blank" rel="noopener noreferrer">
        <GitHubMark />
        <span>GitHub</span>{" "}
        <span className="site-footer-ext" aria-hidden="true">
          ↗
        </span>
      </a>
    </footer>
  );
}
