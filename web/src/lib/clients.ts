import type { Category } from "../../../src/engine/types";

export const FREE_MODEL = "google/gemini-3.8-flash";

export const MODELS = [
  { id: "google/gemini-3.8-flash", name: "Gemini 3.8 Flash" },
  { id: "anthropic/claude-opus-5.5", name: "Claude Opus 5.5" },
  { id: "anthropic/claude-haiku-5.5", name: "Claude Haiku 5.5" },
  { id: "openai/gpt-5.6-sol", name: "GPT-5.6 Sol" },
  { id: "openai/gpt-5.6-luna", name: "GPT-5.6 Luna" },
  { id: "google/gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
  { id: "google/gemini-4-neon", name: "Gemini 4 Neon" },
];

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
