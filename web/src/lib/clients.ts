import { OpenRouterClient, type ChatClient, type ChatRequest } from "../../../src/engine/openrouter";
import { providerFor } from "../../../src/engine/providers";
import { aliasMatch, type Judge, type Verdict } from "../../../src/engine/judge";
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

export function userClient(apiKey: string): ChatClient {
  const inner = new OpenRouterClient({ apiKey, headers: { "X-Title": "Twenty Questions" }, retries: 3 });
  return { chat: (req: ChatRequest, signal?: AbortSignal) => inner.chat({ ...req, provider: req.provider ?? providerFor(req.model) }, signal) };
}

export async function freeStatus(): Promise<{ available: boolean; gamesLeft: number }> {
  try {
    const r = await fetch("/api/free/status");
    return r.ok ? r.json() : { available: false, gamesLeft: 0 };
  } catch {
    return { available: false, gamesLeft: 0 };
  }
}

export async function freeClient(): Promise<ChatClient | null> {
  const r = await fetch("/api/free/start", { method: "POST", body: "{}" });
  if (!r.ok) return null;
  const { token } = await r.json();
  const inner = new OpenRouterClient({ baseUrl: "/api/free", headers: { "x-game-token": token }, retries: 3 });
  // Sent so a flex 429 can drop to standard; the relay only accepts these tiers.
  return { chat: (req: ChatRequest, signal?: AbortSignal) => inner.chat({ ...req, provider: providerFor(FREE_MODEL) }, signal) };
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${path} ${r.status}`);
  return r.json();
}

export const validateQuestion = (question: string) => post<{ invalid: boolean; pInvalid: number }>("/api/validate", { question });

export const classifyHits = (hits: Array<{ title: string; description: string }>) =>
  post<{ categories: Array<Category | null> }>("/api/classify-hits", { hits }).then((r) => r.categories);

export const classify = (title: string, summary: string) =>
  post<{ category: Category | null; confidence: number }>("/api/classify", { title, summary });

export class RelayJudge implements Judge {
  constructor(private readonly target: { title: string; redirects: string[]; summary: string }) {}
  async judge(guess: string): Promise<Verdict> {
    if (aliasMatch(guess, this.target)) return { correct: true, method: "alias" };
    return post<Verdict>("/api/judge", { ...this.target, guess });
  }
}
