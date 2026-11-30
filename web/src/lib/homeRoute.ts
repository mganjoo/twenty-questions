import { CATEGORIES, type Category } from "../../../src/engine/types";
import { FREE_PAIR, isFreePair, isModel, type Pair } from "./clients";

// Home's picks live in the query string, so a reload, the back button and the OpenRouter sign-in
// (which leaves the page and comes back to the same URL) all keep them:
//   /?c=place&q=eiff&g=<guesser>&a=<answerer>&t=<chosen article>
export interface HomeState {
  category: Category | null;
  q: string;
  pair: Pair;
  // The chosen article; only with a category.
  title: string | null;
}

const isCategory = (c: unknown): c is Category => (CATEGORIES as readonly unknown[]).includes(c);

/** Reads Home from a route like "/?c=place&q=eiff". Anything invalid is dropped; `pair` fills in missing models. */
export function parseHome(route: string, pair: Pair = FREE_PAIR): HomeState {
  const i = route.indexOf("?");
  const p = new URLSearchParams(i < 0 ? "" : route.slice(i + 1));
  const c = p.get("c");
  const category = isCategory(c) ? c : null;
  const g = p.get("g");
  const a = p.get("a");
  const t = p.get("t")?.trim();
  return {
    category,
    q: (category && p.get("q")) || "",
    pair: isModel(g) && isModel(a) ? { guesser: g, answerer: a } : pair,
    title: (category && t) || null,
  };
}

/** The URL for a Home state, with only the keys that are set; the empty Home is "/". */
export function homeUrl(s: HomeState): string {
  const p = new URLSearchParams();
  if (s.category) {
    p.set("c", s.category);
    if (s.q) p.set("q", s.q);
  }
  if (!isFreePair(s.pair)) {
    p.set("g", s.pair.guesser);
    p.set("a", s.pair.answerer);
  }
  if (s.category && s.title) p.set("t", s.title);
  const qs = p.toString();
  return qs ? `/?${qs}` : "/";
}

/** Home with a pair already picked: "/" for the free pair, and for models no longer on the list. */
export const pairHome = (guesser: string, answerer: string): string =>
  homeUrl({ category: null, q: "", title: null, pair: isModel(guesser) && isModel(answerer) ? { guesser, answerer } : FREE_PAIR });
