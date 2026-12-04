import { CATEGORIES, type Category } from "../../../src/engine/types";

/** The tiles on Home, in reading order. */
export const ALPHABETICAL: Category[] = [...CATEGORIES].sort((a, b) => a.localeCompare(b));

const PLURAL: Record<Category, string> = {
  animal: "animals",
  "creative work": "creative works",
  "fictional character": "fictional characters",
  food: "foods",
  person: "people",
  place: "places",
};

/** "an animal", "a city". */
export const withArticle = (c: Category) => `${/^[aeiou]/.test(c) ? "an" : "a"} ${c}`;

export const searchPlaceholder = (c: Category, locked: boolean, connectEnabled = true) =>
  locked && connectEnabled ? "Connect OpenRouter to play" : `Type ${withArticle(c)} for the bot to guess`;

/** "No animals match “tig”". */
export const noMatches = (c: Category, q: string) => `No ${PLURAL[c]} match “${q.trim()}”`;

/** Shown under the "No … match" line when the Why? button is opened. */
export const WHY_NO_MATCH = "Things come from English Wikipedia for now, so every answer can be checked against the same article.";

/** What Home's picker holds: the picked category and the search text. */
export type HomePick = { category: Category | null; q: string };

/** Picking, swapping or clearing a category always starts a new search. */
export function pickCategory(_: HomePick, category: Category | null): HomePick {
  return { category, q: "" };
}

export type HitsView<H> =
  | { kind: "none" }
  | { kind: "rows"; rows: H[] }
  | { kind: "thinking" }
  | { kind: "empty"; text: string }
  | { kind: "failed" };

/**
 * What goes under the model row. Only hits classified into the picked category show;
 * other categories and unplayable (null) hits are left out. Until a hit qualifies,
 * pending search or classification shows the Thinking dots rather than an empty message.
 * `searchedFor` is the query the hits came from; `failed` means classifying them failed.
 */
export function hitsView<H extends { title: string }>(o: {
  category: Category;
  q: string;
  searchedFor: string;
  hits: H[];
  cats: Record<string, Category | null>;
  failed: boolean;
}): HitsView<H> {
  if (!o.q.trim()) return { kind: "none" };
  const rows = o.hits.filter((h) => o.cats[h.title] === o.category);
  if (rows.length) return { kind: "rows", rows };
  if (o.searchedFor !== o.q) return { kind: "thinking" };
  if (o.failed) return { kind: "failed" };
  if (o.hits.some((h) => !(h.title in o.cats))) return { kind: "thinking" };
  return { kind: "empty", text: noMatches(o.category, o.q) };
}
