import { useSyncExternalStore } from "react";
import { AUTO_MODEL, BENCH_MODEL_NAMES, MODELS } from "../../../src/engine/models";
import type { Category } from "../../../src/engine/types";
import type { SiteStats, StumpedGame } from "../../../src/server/archive";
import type { FreeStatus } from "./picker";

export type { ModelStats, SiteStats, StumpedGame } from "../../../src/server/archive";
export { AUTO_MODEL, MODELS } from "../../../src/engine/models";

export const modelName = (id: string) =>
  id === "human"
    ? "You"
    : id === AUTO_MODEL
      ? "Auto"
      : (MODELS.find((m) => m.id === id)?.name ??
        (Object.hasOwn(BENCH_MODEL_NAMES, id) ? BENCH_MODEL_NAMES[id]! : id.split("/").pop()!));

export async function freeStatus(): Promise<FreeStatus> {
  try {
    const r = await fetch("/api/free/status");
    if (r.ok) return (await r.json()) as FreeStatus;
  } catch {}
  return { available: false, gamesLeft: 0, humanAvailable: false, humanGamesLeft: 0 };
}

let freeState: FreeStatus | null = null;
let freeInFlight: Promise<FreeStatus> | null = null;
const freeListeners = new Set<() => void>();
const notifyFree = () => freeListeners.forEach((l) => l());
const subscribeFree = (l: () => void) => (freeListeners.add(l), () => freeListeners.delete(l));

export const useFreeStatus = () => useSyncExternalStore(subscribeFree, () => freeState);

export function refreshFreeStatus(): Promise<FreeStatus> {
  if (!freeInFlight) {
    freeInFlight = freeStatus()
      .then((next) => {
        freeState = next;
        notifyFree();
        return next;
      })
      .finally(() => {
        freeInFlight = null;
      });
  }
  return freeInFlight;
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

export type Stats = { played: number; stumped: number; lastId?: string | null; lastStumpedId?: string | null };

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

export type StatsPart = { text: string; href?: string };

/**
 * "Played 12 times · stumped 3 · last game", or null when never played. "last game" links
 * to the latest game; "stumped" links to the latest lost one when that isn't the latest game.
 */
export function statsLine(s: Stats | null): StatsPart[] | null {
  if (!s || s.played <= 0) return null;
  const parts: StatsPart[] = [{ text: `Played ${times(s.played)}` }];
  if (s.stumped > 0) {
    const href = s.lastStumpedId && s.lastStumpedId !== s.lastId ? `/game/${s.lastStumpedId}` : undefined;
    parts.push({ text: `stumped ${s.stumped === 1 ? "once" : s.stumped}`, href });
  }
  if (s.lastId) parts.push({ text: "last game", href: `/game/${s.lastId}` });
  return parts;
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
