import { MODELS } from "../../../src/engine/models";
import type { Category } from "../../../src/engine/types";
import type { SiteStats, StumpedGame } from "../../../src/server/archive";

export type { ModelStats, SiteStats, StumpedGame } from "../../../src/server/archive";
export { FREE_PAIR, MODELS, isFreePair, isModel, type Pair } from "../../../src/engine/models";

export const modelName = (id: string) => MODELS.find((m) => m.id === id)?.name ?? id.split("/").pop()!;

export async function freeStatus(): Promise<{ available: boolean; gamesLeft: number }> {
  try {
    const r = await fetch("/api/free/status");
    return r.ok ? r.json() : { available: false, gamesLeft: 0 };
  } catch {
    return { available: false, gamesLeft: 0 };
  }
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${path} ${r.status}`);
  return r.json();
}

export const classifyHits = (hits: Array<{ title: string; description: string }>) =>
  post<{ categories: Array<Category | null> }>("/api/classify-hits", { hits }).then((r) => r.categories);

export const classify = (title: string, summary: string) =>
  post<{ category: Category | null; confidence: number }>("/api/classify", { title, summary });

export type Stats = { played: number; stumped: number };

/** How a thing has gone before. Null on any failure, or if it takes over 2 s, so the line just doesn't show. */
export async function fetchStats(title: string): Promise<Stats | null> {
  try {
    const r = await fetch(`/api/stats?title=${encodeURIComponent(title)}`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return null;
    const s = await r.json();
    return typeof s?.played === "number" && typeof s?.stumped === "number" ? s : null;
  } catch {
    return null;
  }
}

const times = (n: number) => (n === 1 ? "once" : `${n} times`);

/** "Played 12 times · stumped 3", or null when never played. */
export function statsLine(s: Stats | null): string | null {
  if (!s || s.played <= 0) return null;
  const stumped = s.stumped <= 0 ? "" : ` · stumped ${s.stumped === 1 ? "once" : s.stumped}`;
  return `Played ${times(s.played)}${stumped}`;
}

/** Games played on the site, for /stats. Null on failure. */
export async function fetchSiteStats(): Promise<SiteStats | null> {
  try {
    const r = await fetch("/api/stats/site");
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

/** Lost games, newest first, the page before `before` (a finished_at). Null on failure. */
export async function fetchStumped(before?: string): Promise<{ games: StumpedGame[]; more: boolean } | null> {
  try {
    const r = await fetch(`/api/stats/stumped${before ? `?before=${encodeURIComponent(before)}` : ""}`);
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}
