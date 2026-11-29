import { MODELS } from "../../../src/engine/models";
import type { Category } from "../../../src/engine/types";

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
