import { motion } from "motion/react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type AnchorHTMLAttributes, type MouseEvent } from "react";
import { follow, isPlainClick, navigate } from "./lib/nav";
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
  if (category === "") return null;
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

type RegisterLeaveGuard = () => () => void;
const noopRegister: RegisterLeaveGuard = () => () => {};
export const LeaveGuardContext = createContext<RegisterLeaveGuard>(noopRegister);
export const LeaveGuardStateContext = createContext<boolean>(false);

export type ViewportHeightMode = "normal" | "short" | "tiny";

export function viewportHeightMode(height: number): ViewportHeightMode {
  if (height <= 300) return "tiny";
  if (height <= 440) return "short";
  return "normal";
}

export interface VisualViewportState {
  height: number | null;
  offsetTop: number;
  mode: ViewportHeightMode;
}

/** Tracks the browser visual viewport (for mobile soft keyboards & resizes) on boxed game routes. */
export function useVisualViewport(enabled: boolean): VisualViewportState {
  const [state, setState] = useState<VisualViewportState>({ height: null, offsetTop: 0, mode: "normal" });

  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      setState({ height: null, offsetTop: 0, mode: "normal" });
      return;
    }

    let prevShort = false;
    const read = () => {
      const vv = window.visualViewport;
      const height = Math.round(vv ? vv.height : window.innerHeight);
      const rawOffset = vv ? Math.round(vv.offsetTop) : 0;
      const kbShrunk = vv ? vv.height < window.innerHeight - 60 : false;
      const offsetTop = kbShrunk && rawOffset > 0 ? rawOffset : 0;
      const mode = viewportHeightMode(height);

      // When a mobile soft keyboard dismisses after Safari shifted scrollY, reset cleanly.
      if (prevShort && !kbShrunk && window.scrollY > 0) {
        window.scrollTo(0, 0);
      }
      prevShort = kbShrunk;

      setState((cur) => (cur.height === height && cur.offsetTop === offsetTop && cur.mode === mode ? cur : { height, offsetTop, mode }));
    };

    read();
    const vv = window.visualViewport;
    vv?.addEventListener("resize", read);
    vv?.addEventListener("scroll", read);
    window.addEventListener("resize", read);
    window.addEventListener("orientationchange", read);
    return () => {
      vv?.removeEventListener("resize", read);
      vv?.removeEventListener("scroll", read);
      window.removeEventListener("resize", read);
      window.removeEventListener("orientationchange", read);
    };
  }, [enabled]);

  return state;
}

export function HomeIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 10.5L12 3l9 7.5" />
      <path d="M5.5 9.5V20a1 1 0 0 0 1 1H10v-6h4v6h3.5a1 1 0 0 0 1-1V9.5" />
    </svg>
  );
}

/** Tracks whether any mounted screen wants confirmation before leaving via the topbar wordmark. */
export function useLeaveGuardController(): { guarded: boolean; register: RegisterLeaveGuard } {
  const [count, setCount] = useState(0);
  const register = useCallback<RegisterLeaveGuard>(() => {
    setCount((n) => n + 1);
    return () => setCount((n) => Math.max(0, n - 1));
  }, []);
  return { guarded: count > 0, register };
}

/** Registers a leave guard while `active` is true (clears on false or unmount). */
export function useLeaveGuard(active: boolean): void {
  const register = useContext(LeaveGuardContext);
  useEffect(() => (active ? register() : undefined), [active, register]);
}

export function handleWordmarkClick(
  e: Pick<MouseEvent<HTMLAnchorElement>, "defaultPrevented" | "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "preventDefault">,
  {
    guarded,
    onPrompt,
    onNavigate,
  }: {
    guarded: boolean;
    onPrompt: () => void;
    onNavigate: (to: string) => void;
  },
): "prompt" | "navigate" | "ignore" {
  if (!isPlainClick(e)) return "ignore";
  e.preventDefault();
  if (guarded) {
    onPrompt();
    return "prompt";
  }
  onNavigate("/");
  return "navigate";
}

export function Topbar({
  guarded = false,
  route,
  initialConfirming = false,
  onNavigate = navigate,
}: {
  guarded?: boolean;
  route?: string;
  initialConfirming?: boolean;
  onNavigate?: (to: string) => void;
}) {
  const activeGuard = guarded && route !== "/";
  const [confirming, setConfirming] = useState(initialConfirming && activeGuard);
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setConfirming(false);
  }, [route]);

  useEffect(() => {
    if (!activeGuard) setConfirming(false);
  }, [activeGuard]);

  useEffect(() => {
    if (!confirming) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setConfirming(false);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (barRef.current && e.target instanceof Node && !barRef.current.contains(e.target)) {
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

  function onWordmarkClick(e: MouseEvent<HTMLAnchorElement>) {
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

  return (
    <div className="topbar" ref={barRef}>
      <a className="wordmark" href="/" aria-expanded={activeGuard ? showConfirm : undefined} onClick={onWordmarkClick}>
        20<span className="q">?</span>
      </a>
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
    </div>
  );
}

export const GITHUB_REPO_URL = "https://github.com/mganjoo/twenty-questions";
export const BLOG_POST_URL = "https://ganjoo.xyz/writings/20-questions-bench";

export function SiteFooter() {
  return (
    <footer className="site-footer">
      Built by Milind Ganjoo
      <span className="site-footer-sep" aria-hidden="true">
        ·
      </span>
      <a className="site-footer-link" href={BLOG_POST_URL} target="_blank" rel="noopener noreferrer">
        Blog post
      </a>
      <span className="site-footer-sep" aria-hidden="true">
        ·
      </span>
      <a className="site-footer-link" href={GITHUB_REPO_URL} target="_blank" rel="noopener noreferrer">
        GitHub
      </a>
    </footer>
  );
}
