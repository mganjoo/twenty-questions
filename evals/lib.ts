import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LlmAnswerer, type AnswererSnapshot } from "../src/engine/answerer";
import type { ChatClient, Message } from "../src/engine/chat";
import type { JevClient } from "../src/engine/jev";
import { evaluateHumanTurn } from "../src/engine/judge";
import { answererEffortFor } from "../src/engine/models";
import { ANSWER_TEXT, ANSWERS, type Answer } from "../src/engine/rules";
import {
  CATEGORIES,
  addUsage,
  emptyUsage,
  type AnswerTurn,
  type Category,
  type QuestionEvent,
  type Usage,
} from "../src/engine/types";
import { firstParagraph } from "../src/engine/wiki";

export const MAX_SNAPSHOTS = 25;

export const EVALS_DIR = dirname(fileURLToPath(import.meta.url));
export const SNAPSHOTS_PATH = join(EVALS_DIR, "snapshots.json");
export const ARTICLES_DIR = join(EVALS_DIR, "articles");

export type SnapshotVerdict = "correct" | Answer;

export interface SnapshotHistoryTurn {
  q: string;
  a: Answer;
  reason?: string;
}

export interface SnapshotTarget {
  title: string;
  category: Category;
  redirects?: string[];
  themes?: string[];
}

export interface SnapshotCase {
  id: string;
  why: string;
  target: SnapshotTarget;
  article: string;
  history: SnapshotHistoryTurn[];
  input: string;
  expect: ReadonlyArray<SnapshotVerdict>;
}

const VALID_CATEGORIES = new Set<string>(CATEGORIES);
const VALID_ANSWERS = new Set<string>(ANSWERS);
const VALID_VERDICTS = new Set<string>(["correct", ...ANSWERS]);

export function loadSnapshots(snapshotsPath = SNAPSHOTS_PATH): unknown {
  return JSON.parse(readFileSync(snapshotsPath, "utf8")) as unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

export function validateSnapshots(raw: unknown, articlesDir = ARTICLES_DIR): SnapshotCase[] {
  const errors: string[] = [];
  if (!Array.isArray(raw)) {
    throw new Error("Invalid snapshots: root value must be an array");
  }
  if (raw.length === 0) {
    errors.push("snapshots must contain at least 1 case");
  }
  if (raw.length > MAX_SNAPSHOTS) {
    errors.push(`too many snapshots (${raw.length} > MAX_SNAPSHOTS=${MAX_SNAPSHOTS})`);
  }

  const seenIds = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const prefix = `case[${i}]`;
    if (!isRecord(item)) {
      errors.push(`${prefix}: must be an object`);
      continue;
    }

    const id = item.id;
    const label = isNonEmptyString(id) ? id : prefix;
    if (!isNonEmptyString(id)) {
      errors.push(`${prefix}: id must be a non-empty string`);
    } else if (seenIds.has(id)) {
      errors.push(`${label}: duplicate id`);
    } else {
      seenIds.add(id);
    }

    if (!isNonEmptyString(item.why)) {
      errors.push(`${label}: why must be a non-empty string`);
    }

    if (!isRecord(item.target)) {
      errors.push(`${label}: target must be an object`);
    } else {
      if (!isNonEmptyString(item.target.title)) {
        errors.push(`${label}: target.title must be a non-empty string`);
      }
      if (typeof item.target.category !== "string" || !VALID_CATEGORIES.has(item.target.category)) {
        errors.push(`${label}: target.category must be one of ${CATEGORIES.join(", ")}`);
      }
      if (item.target.redirects !== undefined && !isStringArray(item.target.redirects)) {
        errors.push(`${label}: target.redirects must be an array of strings`);
      }
      if (item.target.themes !== undefined && !isStringArray(item.target.themes)) {
        errors.push(`${label}: target.themes must be an array of strings`);
      }
    }

    if (!isNonEmptyString(item.article)) {
      errors.push(`${label}: article must be a non-empty filename`);
    } else if (item.article.includes("/") || item.article.includes("\\") || item.article.includes("..")) {
      errors.push(`${label}: article must be a plain filename under evals/articles/`);
    } else if (!existsSync(join(articlesDir, item.article))) {
      errors.push(`${label}: missing frozen article ${join(articlesDir, item.article)}`);
    }

    if (!Array.isArray(item.history)) {
      errors.push(`${label}: history must be an array`);
    } else {
      for (let j = 0; j < item.history.length; j++) {
        const h = item.history[j];
        if (!isRecord(h)) {
          errors.push(`${label}: history[${j}] must be an object`);
          continue;
        }
        if (!isNonEmptyString(h.q)) {
          errors.push(`${label}: history[${j}].q must be a non-empty string`);
        }
        if (typeof h.a !== "string" || !VALID_ANSWERS.has(h.a)) {
          errors.push(`${label}: history[${j}].a must be one of ${ANSWERS.join(", ")}`);
        }
        if (h.reason !== undefined && typeof h.reason !== "string") {
          errors.push(`${label}: history[${j}].reason must be a string`);
        }
      }
    }

    if (!isNonEmptyString(item.input)) {
      errors.push(`${label}: input must be a non-empty string`);
    }

    if (!Array.isArray(item.expect) || item.expect.length === 0) {
      errors.push(`${label}: expect must be a non-empty array`);
    } else {
      for (const v of item.expect) {
        if (typeof v !== "string" || !VALID_VERDICTS.has(v)) {
          errors.push(`${label}: invalid expect verdict ${JSON.stringify(v)}`);
        }
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Invalid snapshots:\n- ${errors.join("\n- ")}`);
  }
  return raw as SnapshotCase[];
}

export function buildHistoryEvents(history: readonly SnapshotHistoryTurn[]): QuestionEvent[] {
  return history.map((h, i) => ({
    type: "question",
    turn: i + 1,
    question: h.q,
    answer: h.a,
    reason: h.reason ?? "",
    rejectedReplies: [],
    commands: [],
    cited: [],
    citedUnseen: [],
  }));
}

export function buildAnswererSnapshot(history: readonly SnapshotHistoryTurn[]): AnswererSnapshot {
  const messages: Message[] = [];
  const turns: AnswerTurn[] = [];
  for (const h of history) {
    const userMsg: Message = { role: "user", content: h.q };
    const assistantMsg: Message = {
      role: "assistant",
      content: h.reason ? `${ANSWER_TEXT[h.a]}\n${h.reason}` : ANSWER_TEXT[h.a],
    };
    messages.push(userMsg, assistantMsg);
    turns.push({ question: h.q, messages: [userMsg, assistantMsg] });
  }
  return {
    usage: emptyUsage(),
    messages,
    seenOutputs: "",
    pending: [],
    turns,
  };
}

export interface SnapshotRunDeps {
  chat: ChatClient;
  jev: JevClient;
  model: string;
  readArticle?: (filename: string) => string;
  articlesDir?: string;
  signal?: AbortSignal;
}

export interface SingleSnapshotResult {
  verdict: SnapshotVerdict;
  ok: boolean;
  reason: string;
  usage: Usage;
  durationMs: number;
}

export async function runSingleSnapshot(tc: SnapshotCase, deps: SnapshotRunDeps): Promise<SingleSnapshotResult> {
  const started = Date.now();
  const article = deps.readArticle
    ? deps.readArticle(tc.article)
    : readFileSync(join(deps.articlesDir ?? ARTICLES_DIR, tc.article), "utf8");
  const target = {
    title: tc.target.title,
    category: tc.target.category,
    redirects: tc.target.redirects ?? [],
    themes: tc.target.themes ?? [],
  };
  const historyEvents = buildHistoryEvents(tc.history);
  const usage = emptyUsage();

  const evaluated = await evaluateHumanTurn(deps.jev, target, firstParagraph(article), historyEvents, tc.input);
  if (evaluated.usage) addUsage(usage, evaluated.usage);

  const jevNote =
    evaluated.kind === "question"
      ? `jev is_guess=${evaluated.isGuessProbability.toFixed(2)}`
      : `jev is_guess=${evaluated.isGuessProbability?.toFixed(2) ?? "?"}, same=${evaluated.probability?.toFixed(2) ?? "?"}`;

  if (evaluated.kind === "guess" && evaluated.correct) {
    const reason = evaluated.method === "alias" ? "alias match" : jevNote;
    return {
      verdict: "correct",
      ok: tc.expect.includes("correct"),
      reason,
      usage,
      durationMs: Date.now() - started,
    };
  }

  const answerer = new LlmAnswerer(deps.chat, deps.model, target, article, true, deps.signal, {
    effort: answererEffortFor(deps.model),
  });
  if (tc.history.length > 0) {
    answerer.restore(buildAnswererSnapshot(tc.history));
  }
  const ans = await answerer.answer(tc.input);
  addUsage(usage, answerer.usage);

  const ok = tc.expect.includes(ans.answer);
  const reason = !ok && tc.expect.includes("correct") ? `[${jevNote}] ${ans.reason}` : ans.reason;

  return {
    verdict: ans.answer,
    ok,
    reason,
    usage,
    durationMs: Date.now() - started,
  };
}

export interface MajorityRetryResult<T extends { ok: boolean }> {
  ok: boolean;
  attempts: number;
  results: T[];
  final: T;
}

// Runs once; if it passes, returns immediately (zero extra cost).
// On failure (when retry=true), runs up to 2 more attempts and passes iff >= 2 of 3 pass
// (early-stopping after 2 consecutive failures since 2/3 is then unreachable).
export async function runWithMajorityRetry<T extends { ok: boolean }>(
  fn: () => Promise<T>,
  retry = true,
): Promise<MajorityRetryResult<T>> {
  const first = await fn();
  if (first.ok || !retry) {
    return { ok: first.ok, attempts: 1, results: [first], final: first };
  }

  const second = await fn();
  if (!second.ok) {
    return { ok: false, attempts: 2, results: [first, second], final: second };
  }

  const third = await fn();
  return { ok: third.ok, attempts: 3, results: [first, second, third], final: third };
}
