import type { ChatClient, Message } from "../../engine/chat";
import { ANSWERS, type Answer } from "../../engine/rules";
import { emptyAnswerCounts } from "./extract";
import type {
  DisagreementKind,
  EvalTargetRef,
  ExtractedTurn,
  NormalizedQuestionGroup,
  SemanticCluster,
  TargetQuestionSet,
} from "./types";

export class PartitionValidationError extends Error {
  constructor(
    public readonly targetId: string,
    public readonly reason: string,
  ) {
    super(`invalid semantic clustering for target "${targetId}": ${reason}`);
    this.name = "PartitionValidationError";
  }
}

export function clusterSystemPrompt(): string {
  return [
    "You group semantically identical yes/no questions asked about the same secret target in 20 Questions.",
    "You will receive the target name/category and a numbered list of unique questions (1..N).",
    "Group ONLY questions that ask the EXACT SAME underlying yes/no fact and MUST share the same truth value for this target (pure paraphrases/rewordings).",
    'NEVER merge broader and narrower questions (e.g., "Is it European?" vs "Is it British?", "Was it before 1900?" vs "Was it before 1950?"), or questions with different qualifiers or scopes. When in doubt, keep questions in separate singleton clusters.',
    "Every integer ID from 1 to N must appear in EXACTLY ONE cluster.",
    'Reply with ONLY valid JSON in the exact format: {"clusters": [[1, 4], [2], [3, 5]]}.',
  ].join("\n");
}

export function clusterUserPrompt(target: EvalTargetRef, groups: readonly NormalizedQuestionGroup[]): string {
  const lines = groups.map((g) => `${g.id}. ${g.canonical}`);
  return `Target: ${target.title} (${target.category})\n\nQuestions:\n${lines.join("\n")}`;
}

function extractJsonPayload(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) return fenced[1]!.trim();
  const firstObj = trimmed.indexOf("{");
  const lastObj = trimmed.lastIndexOf("}");
  if (firstObj !== -1 && lastObj > firstObj) {
    return trimmed.slice(firstObj, lastObj + 1);
  }
  const firstArr = trimmed.indexOf("[");
  const lastArr = trimmed.lastIndexOf("]");
  if (firstArr !== -1 && lastArr > firstArr) {
    return trimmed.slice(firstArr, lastArr + 1);
  }
  return trimmed;
}

export type PartitionParseResult =
  | { ok: true; clusters: number[][] }
  | { ok: false; error: string };

/**
 * Parses and strictly validates that a clustering reply forms an exact partition of `1..expectedCount`:
 * every ID `1..N` appears in exactly one non-empty cluster, with no duplicates, omissions, or out-of-range IDs.
 */
export function parseAndValidatePartition(text: string, expectedCount: number): PartitionParseResult {
  if (expectedCount === 0) return { ok: true, clusters: [] };

  let raw: unknown;
  try {
    raw = JSON.parse(extractJsonPayload(text));
  } catch (err) {
    return { ok: false, error: `malformed JSON (${(err as Error).message})` };
  }

  let rawClusters: unknown;
  if (Array.isArray(raw)) {
    rawClusters = raw;
  } else if (typeof raw === "object" && raw !== null && Array.isArray((raw as { clusters?: unknown }).clusters)) {
    rawClusters = (raw as { clusters: unknown[] }).clusters;
  } else {
    return { ok: false, error: 'expected JSON object with "clusters" array (e.g. {"clusters": [[1, 2], [3]]})' };
  }

  const clusters = rawClusters as unknown[];
  if (clusters.length === 0) {
    return { ok: false, error: "clusters array must not be empty" };
  }

  const seen = new Set<number>();
  const duplicates: number[] = [];
  const outOfRange: unknown[] = [];
  const normalized: number[][] = [];

  for (let i = 0; i < clusters.length; i++) {
    const c = clusters[i];
    if (!Array.isArray(c) || c.length === 0) {
      return { ok: false, error: `cluster[${i}] must be a non-empty array of integer IDs` };
    }
    const ids: number[] = [];
    for (const item of c) {
      if (typeof item !== "number" || !Number.isInteger(item) || item < 1 || item > expectedCount) {
        outOfRange.push(item);
        continue;
      }
      if (seen.has(item)) {
        duplicates.push(item);
      } else {
        seen.add(item);
      }
      ids.push(item);
    }
    ids.sort((a, b) => a - b);
    normalized.push(ids);
  }

  const missing: number[] = [];
  for (let id = 1; id <= expectedCount; id++) {
    if (!seen.has(id)) missing.push(id);
  }

  const problems: string[] = [];
  if (outOfRange.length > 0) problems.push(`out-of-range/invalid IDs: [${outOfRange.join(", ")}]`);
  if (duplicates.length > 0) problems.push(`duplicate IDs: [${[...new Set(duplicates)].sort((a, b) => a - b).join(", ")}]`);
  if (missing.length > 0) problems.push(`missing IDs: [${missing.join(", ")}]`);

  if (problems.length > 0) {
    return { ok: false, error: problems.join("; ") };
  }

  normalized.sort((a, b) => a[0]! - b[0]!);
  return { ok: true, clusters: normalized };
}

/**
 * Runs 1 LLM call per target to semantically cluster normalized unique questions `1..N`,
 * validating partition completeness and retrying on invalid groupings.
 */
export async function clusterTargetQuestions(opts: {
  client: ChatClient;
  model: string;
  target: EvalTargetRef;
  groups: readonly NormalizedQuestionGroup[];
  maxAttempts?: number;
  signal?: AbortSignal;
}): Promise<number[][]> {
  const n = opts.groups.length;
  if (n === 0) return [];
  if (n === 1) return [[1]];

  const maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
  const messages: Message[] = [
    { role: "system", content: clusterSystemPrompt() },
    { role: "user", content: clusterUserPrompt(opts.target, opts.groups) },
  ];

  let lastError = "no valid response";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await opts.client.chat({ model: opts.model, messages }, opts.signal);
    const content = res.message.content ?? "";
    const parsed = parseAndValidatePartition(content, n);
    if (parsed.ok) {
      return parsed.clusters;
    }
    lastError = parsed.error;
    if (attempt < maxAttempts) {
      messages.push({ role: "assistant", content });
      messages.push({
        role: "user",
        content: `Invalid grouping: ${parsed.error}. Every integer ID from 1 to ${n} must appear in EXACTLY ONE cluster. Reply with ONLY valid JSON: {"clusters": [[...]]}.`,
      });
    }
  }

  throw new PartitionValidationError(opts.target.id, `failed after ${maxAttempts} attempts: ${lastError}`);
}

/**
 * Computes cluster-level disagreement from aggregated answer counts:
 * - "hard": both "yes" and "no" occurred across member turns
 * - "soft": at least two distinct answers occurred, without both "yes" and "no" (e.g. yes + not_sure)
 * - "none": all member turns had the same answer
 */
export function computeDisagreement(answerCounts: Record<Answer, number>): DisagreementKind {
  if (answerCounts.yes > 0 && answerCounts.no > 0) return "hard";
  const distinct = ANSWERS.filter((a) => answerCounts[a] > 0).length;
  return distinct >= 2 ? "soft" : "none";
}

export function buildSemanticClusters(
  targetSet: TargetQuestionSet,
  partition: readonly (readonly number[])[],
): SemanticCluster[] {
  const n = targetSet.groups.length;
  if (n === 0) return [];

  const check = parseAndValidatePartition(JSON.stringify({ clusters: partition }), n);
  if (!check.ok) {
    throw new PartitionValidationError(targetSet.target.id, check.error);
  }

  const groupById = new Map<number, NormalizedQuestionGroup>(targetSet.groups.map((g) => [g.id, g]));

  return check.clusters.map((ids, idx) => {
    const memberGroups = ids.map((id) => groupById.get(id)!);
    const turns: ExtractedTurn[] = [];
    const answerCounts = emptyAnswerCounts();
    let turnSum = 0;

    for (const g of memberGroups) {
      for (const t of g.turns) {
        turns.push(t);
        answerCounts[t.answer]++;
        turnSum += t.turn;
      }
    }

    const bestGroup = [...memberGroups].sort((a, b) => b.turns.length - a.turns.length || a.id - b.id)[0]!;
    const memberCount = turns.length;
    const disagreement = computeDisagreement(answerCounts);
    const notSureRate = memberCount > 0 ? answerCounts.not_sure / memberCount : 0;
    const avgTurn = memberCount > 0 ? turnSum / memberCount : 0;

    return {
      clusterId: `${targetSet.target.id}__c${String(idx + 1).padStart(3, "0")}`,
      target: targetSet.target,
      article: targetSet.article,
      articleSource: targetSet.articleSource,
      canonical: bestGroup.canonical,
      questionIds: ids,
      memberQuestions: memberGroups.map((g) => g.canonical),
      memberCount,
      answerCounts,
      disagreement,
      notSureRate,
      avgTurn,
      turns,
    };
  });
}
