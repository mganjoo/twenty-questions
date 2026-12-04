import { CATEGORIES, type Category } from "../../../src/engine/types";
import { AUTO_ANSWERER, FREE_PAIR, isFreePair, isModel, type Pair } from "./clients";

export type HomeMode = "ai" | "human";

export const HUMAN_DEFAULT_PAIR: Pair = { guesser: FREE_PAIR.guesser, answerer: AUTO_ANSWERER };

// Home's picks live in the query string, so a reload, the back button and the OpenRouter sign-in
// (which leaves the page and comes back to the same URL) all keep them:
//   AI vs AI:   /?c=place&q=eiff&g=<guesser>&a=<answerer>&t=<chosen article>
//   You vs AI:  /?m=you&c=place&a=<answerer>  (answerer omitted for Auto)
export interface HomeState {
  mode: HomeMode;
  category: Category | null;
  q: string;
  pair: Pair;
  // The chosen article; only in AI vs AI with a category.
  title: string | null;
}

const isCategory = (c: unknown): c is Category => (CATEGORIES as readonly unknown[]).includes(c);

/** Reads Home from a route like "/?c=place&q=eiff" or "/?m=you&c=place". Anything invalid is dropped; `pair` fills in missing models. */
export function parseHome(route: string, pair?: Pair): HomeState {
  const i = route.indexOf("?");
  const p = new URLSearchParams(i < 0 ? "" : route.slice(i + 1));
  const mode: HomeMode = p.get("m") === "you" ? "human" : "ai";
  const c = p.get("c");
  const category = isCategory(c) ? c : null;
  const g = p.get("g");
  const a = p.get("a");
  if (mode === "human") {
    const fallback = pair ?? HUMAN_DEFAULT_PAIR;
    return {
      mode,
      category,
      q: "",
      pair: isModel(a) ? { guesser: fallback.guesser, answerer: a } : fallback,
      title: null,
    };
  }
  const fallback = pair ?? FREE_PAIR;
  const t = p.get("t")?.trim();
  return {
    mode,
    category,
    q: (category && p.get("q")) || "",
    pair: isModel(g) && isModel(a) ? { guesser: g, answerer: a } : fallback,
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
    if (s.pair.answerer !== AUTO_ANSWERER && isModel(s.pair.answerer)) p.set("a", s.pair.answerer);
    return `/?${p.toString()}`;
  }
  if (s.category) {
    p.set("c", s.category);
    if (s.q) p.set("q", s.q);
  }
  if (!isFreePair(s.pair) && isModel(s.pair.guesser) && isModel(s.pair.answerer)) {
    p.set("g", s.pair.guesser);
    p.set("a", s.pair.answerer);
  }
  if (s.category && s.title) p.set("t", s.title);
  const qs = p.toString();
  return qs ? `/?${qs}` : "/";
}

/** Home with a pair already picked: "/" for the free pair, "/?m=you" for human Auto games. */
export const pairHome = (guesser: string, answerer: string): string => {
  if (guesser === "human") {
    return homeUrl({
      mode: "human",
      category: null,
      q: "",
      title: null,
      pair: { guesser: FREE_PAIR.guesser, answerer: answerer !== AUTO_ANSWERER && isModel(answerer) ? answerer : AUTO_ANSWERER },
    });
  }
  return homeUrl({ mode: "ai", category: null, q: "", title: null, pair: isModel(guesser) && isModel(answerer) ? { guesser, answerer } : FREE_PAIR });
};
