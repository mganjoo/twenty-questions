import type { ChatClient } from "../../engine/chat";
import type { Category } from "../../engine/types";
import { mapLimit } from "./budget";
import { DEFAULT_CHUNK_SIZE, DEFAULT_SORT_CONCURRENCY } from "./types";

export function sorterSystemPrompt(category: Category): string {
  return `You sort candidates for a game of 20 Questions (category: ${category}). You get one yes/no question and a numbered list of Wikipedia article titles. For each one, decide whether the truthful answer to the question, on its most natural reading, is Yes or No for that thing. Always choose one. Reply with one line per item and nothing else, in the form '<number> Y' or '<number> N'.`;
}

export function parseSortReply(text: string, todo: readonly string[]): Map<number, boolean> {
  const parsed = new Map<number, boolean>();
  for (const m of text.matchAll(/^\s*(\d+)[.:)\s]+\s*([YN])\b/gim)) {
    const i = Number(m[1]) - 1;
    if (i >= 0 && i < todo.length && !parsed.has(i)) {
      parsed.set(i, m[2]!.toUpperCase() === "Y");
    }
  }
  return parsed;
}

/**
 * Sorts a chunk of titles into yes / no for one question.
 * Retries once for any titles the model skipped or garbled; still-missing titles are omitted (dropped).
 */
export async function sortChunk(opts: {
  client: ChatClient;
  model: string;
  category: Category;
  question: string;
  titles: readonly string[];
  signal?: AbortSignal;
}): Promise<Map<string, boolean>> {
  const got = new Map<string, boolean>();
  let todo = [...opts.titles];
  const system = sorterSystemPrompt(opts.category);

  for (let attempt = 0; attempt < 2 && todo.length > 0; attempt++) {
    const list = todo.map((t, i) => `${i + 1}. ${t}`).join("\n");
    const res = await opts.client.chat(
      {
        model: opts.model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: `Question: ${opts.question}\n\n${list}` },
        ],
      },
      opts.signal,
    );
    const parsed = parseSortReply(res.message.content ?? "", todo);
    for (const [idx, isYes] of parsed) {
      got.set(todo[idx]!, isYes);
    }
    todo = todo.filter((_, i) => !parsed.has(i));
  }

  return got;
}

export function chunkTitles(titles: readonly string[], chunkSize = DEFAULT_CHUNK_SIZE): string[][] {
  const size = Math.max(1, chunkSize);
  const chunks: string[][] = [];
  for (let i = 0; i < titles.length; i += size) {
    chunks.push(titles.slice(i, i + size));
  }
  return chunks;
}

export interface SortPoolResult {
  yes: string[];
  no: string[];
  dropped: number;
}

/**
 * Sorts an entire pool of titles in parallel chunks.
 */
export async function sortPool(opts: {
  client: ChatClient;
  model: string;
  category: Category;
  question: string;
  titles: readonly string[];
  chunkSize?: number;
  concurrency?: number;
  signal?: AbortSignal;
}): Promise<SortPoolResult> {
  const chunks = chunkTitles(opts.titles, opts.chunkSize ?? DEFAULT_CHUNK_SIZE);
  const maps = await mapLimit(chunks, opts.concurrency ?? DEFAULT_SORT_CONCURRENCY, (chunk) =>
    sortChunk({
      client: opts.client,
      model: opts.model,
      category: opts.category,
      question: opts.question,
      titles: chunk,
      signal: opts.signal,
    }),
  );

  const yes: string[] = [];
  const no: string[] = [];
  for (const m of maps) {
    for (const [title, isYes] of m) {
      (isYes ? yes : no).push(title);
    }
  }
  const dropped = opts.titles.length - yes.length - no.length;
  return { yes, no, dropped };
}
