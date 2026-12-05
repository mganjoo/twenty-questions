import { CATEGORIES, type Category } from "../../../src/engine/types";

export type HomeMode = "ai" | "human";

// Home's picks live in the query string, so a reload and the back button keep them:
//   AI vs AI:   /?c=place&q=eiff&t=<chosen article>
//   You vs AI:  /?m=you&c=place
export interface HomeState {
  mode: HomeMode;
  category: Category | null;
  q: string;
  // The chosen article; only in AI vs AI with a category.
  title: string | null;
}

const isCategory = (c: unknown): c is Category => (CATEGORIES as readonly unknown[]).includes(c);

/** Reads Home from a route like "/?c=place&q=eiff" or "/?m=you&c=place". Anything invalid is dropped. */
export function parseHome(route: string): HomeState {
  const i = route.indexOf("?");
  const p = new URLSearchParams(i < 0 ? "" : route.slice(i + 1));
  const mode: HomeMode = p.get("m") === "you" ? "human" : "ai";
  const c = p.get("c");
  const category = isCategory(c) ? c : null;
  if (mode === "human") {
    return { mode, category, q: "", title: null };
  }
  const t = p.get("t")?.trim();
  return {
    mode,
    category,
    q: (category && p.get("q")) || "",
    title: (category && t) || null,
  };
}

/** The URL for a Home state, with only the keys that are set; the empty AI vs AI Home is "/". */
export function homeUrl(s: Omit<HomeState, "mode"> & { mode?: HomeMode }): string {
  const mode: HomeMode = s.mode ?? "ai";
  const p = new URLSearchParams();
  if (mode === "human") {
    p.set("m", "you");
    if (s.category) p.set("c", s.category);
    return `/?${p.toString()}`;
  }
  if (s.category) {
    p.set("c", s.category);
    if (s.q) p.set("q", s.q);
    if (s.title) p.set("t", s.title);
  }
  const qs = p.toString();
  return qs ? `/?${qs}` : "/";
}
