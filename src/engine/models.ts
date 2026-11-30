// Models a visitor can pick on Home, as guesser or answerer.
export const MODELS = [
  { id: "google/gemini-3.8-flash", name: "Gemini 3.8 Flash" },
  { id: "anthropic/claude-opus-5.5", name: "Claude Opus 5.5" },
  { id: "anthropic/claude-haiku-5.5", name: "Claude Haiku 5.5" },
  { id: "openai/gpt-5.6-sol", name: "GPT-5.6 Sol" },
  { id: "openai/gpt-5.6-luna", name: "GPT-5.6 Luna" },
  { id: "google/gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
  { id: "google/gemini-4-neon", name: "Gemini 4 Neon" },
] as const;

export interface Pair {
  guesser: string;
  answerer: string;
}

// The only pair the site's key pays for.
export const FREE_PAIR: Pair = { guesser: "google/gemini-4-hydrogen", answerer: "google/gemini-3.8-flash" };

export const isModel = (id: unknown): id is string => MODELS.some((m) => m.id === id);
export const isFreePair = (p: Pair) => p.guesser === FREE_PAIR.guesser && p.answerer === FREE_PAIR.answerer;

// Writes the short article notes beside answers on the site (src/engine/notes.ts). Not a player.
export const NOTE_MODEL = "google/gemini-3.8-flash"; // Flash Lite copied earlier notes instead of returning nothing
