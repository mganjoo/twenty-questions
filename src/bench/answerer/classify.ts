import type { JevClient, JevQuestion } from "../../engine/jev";
import { type TargetCategory, type Usage, addUsage, emptyUsage } from "../../engine/types";
import { type AiBucket, DEFAULT_JEV_BATCH_SIZE, isAiBucket } from "./types";

export const AI_BUCKET_CRITERIA: Record<AiBucket, string> = {
  simple_factual:
    "A straightforward, unambiguous single-fact yes/no question clearly answered by standard facts about the target (e.g., basic category, nationality, living/dead, obvious well-known attribute).",
  nuance_trap:
    "A subtle or tricky factual question involving nicknames/aliases, date or age math, partial or ambiguous traits, edge-case definitions, or article traps/nuances.",
  absence_negative:
    "A question asking about a specific attribute, connection, or fact likely absent from or unmentioned in the Wikipedia article, testing grounded No/Not sure versus guessing from world knowledge.",
  compound_or:
    'A compound question combining two or more options with "or" (or "and"), or a relational/comparative question connecting multiple entities or attributes.',
  context_followup:
    "A follow-up question relying on prior conversation turns, pronouns, or narrowed context (e.g., referring back to earlier turns or late-turn drill-downs dependent on prior Q&A).",
};

export interface ClusterClassificationInput {
  clusterId: string;
  target: string;
  category: TargetCategory;
  target_summary: string;
  question: string;
  avg_turn: number;
}

export interface ClusterClassificationOutput {
  clusterId: string;
  bucket: AiBucket;
  confidence: number;
}

export function chunkItems<T>(items: readonly T[], batchSize = DEFAULT_JEV_BATCH_SIZE): T[][] {
  const size = Math.max(1, batchSize);
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/**
 * Classifies one batch of cluster canonical questions into the 5 AI-game buckets
 * via a single batched Jev `choice` call, mirroring `classifyMany` in `src/engine/judge.ts`.
 */
export async function classifyClusterBatch(
  jev: JevClient,
  items: readonly ClusterClassificationInput[],
): Promise<{ results: ClusterClassificationOutput[]; usage: Usage }> {
  const usage = emptyUsage();
  if (items.length === 0) return { results: [], usage };

  const stateItems = items.map(({ target, category, target_summary, question, avg_turn }) => ({
    target,
    category,
    target_summary,
    question,
    avg_turn,
  }));

  const questions: Record<string, JevQuestion> = Object.fromEntries(
    items.map((it, i) => [
      `item${i}`,
      {
        type: "choice" as const,
        instructions: `Which answerer-benchmark bucket best fits item ${i} (target: "${it.target}", category: ${it.category}, avg_turn: ${it.avg_turn.toFixed(1)}, question: "${it.question}")?`,
        criteria: AI_BUCKET_CRITERIA,
      },
    ]),
  );

  const res = await jev.decide({ items: stateItems }, questions);
  addUsage(usage, res.usage);

  const results: ClusterClassificationOutput[] = items.map((it, i) => {
    const a = res.answers[`item${i}`];
    if (a?.type === "choice" && isAiBucket(a.choice)) {
      return { clusterId: it.clusterId, bucket: a.choice, confidence: a.confidence };
    }
    return { clusterId: it.clusterId, bucket: "simple_factual", confidence: 0 };
  });

  return { results, usage };
}
