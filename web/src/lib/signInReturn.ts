import { CATEGORIES, type Category } from "../../../src/engine/types";

// Signing in leaves the page. Whoever sent the player off says where to come back to,
// and only the latest sign-in counts: saving one kind of return clears the other.
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const DEBUG_KEY = "return-to";
const HOME_KEY = "home-picks";

const store = (): Store | null => {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
};

export interface HomeSecret {
  title: string;
  thumbnail?: string;
  category: Category;
}

/** Home as it was when the player clicked Connect. */
export interface HomeReturn {
  category: Category;
  q: string;
  secret: HomeSecret | null;
}

const isCategory = (c: unknown): c is Category => (CATEGORIES as readonly unknown[]).includes(c);

function parseHome(raw: string | null): HomeReturn | null {
  try {
    const h = JSON.parse(raw ?? "null");
    if (!isCategory(h?.category) || typeof h.q !== "string") return null;
    const s = h.secret;
    const secret =
      s && typeof s.title === "string" && isCategory(s.category) && (s.thumbnail === undefined || typeof s.thumbnail === "string")
        ? { title: s.title, category: s.category, ...(s.thumbnail ? { thumbnail: s.thumbnail } : {}) }
        : null;
    return { category: h.category, q: h.q, secret };
  } catch {
    return null;
  }
}

export function saveHome(h: HomeReturn, s: Store | null = store()) {
  try {
    s?.setItem(HOME_KEY, JSON.stringify(h));
    s?.removeItem(DEBUG_KEY);
  } catch {}
}

/** Reads without clearing, so StrictMode's double render sees it too; call forgetHome once mounted. */
export function savedHome(s: Store | null = store()): HomeReturn | null {
  try {
    return parseHome(s?.getItem(HOME_KEY) ?? null);
  } catch {
    return null;
  }
}

export function forgetHome(s: Store | null = store()) {
  try {
    s?.removeItem(HOME_KEY);
  } catch {}
}

export function saveDebugReturn(hash: string, s: Store | null = store()) {
  try {
    s?.setItem(DEBUG_KEY, hash);
    s?.removeItem(HOME_KEY);
  } catch {}
}

/** The debug page to go back to, read once. */
export function takeDebugReturn(s: Store | null = store()): string | null {
  try {
    const back = s?.getItem(DEBUG_KEY) ?? null;
    s?.removeItem(DEBUG_KEY);
    return back;
  } catch {
    return null;
  }
}
