// Live turn-N snapshot eval runner for You-mode human turns.
// Usage:
//   pnpm eval
//   pnpm eval -- --model google/gemini-4-hydrogen
//   pnpm eval -- --filter hobbit --no-retry
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { TypeSafeJev } from "../src/engine/jev";
import { ANSWERER_TIERS } from "../src/engine/models";
import { OpenRouterClient } from "../src/engine/openrouter";
import { addUsage, emptyUsage } from "../src/engine/types";
import {
  ARTICLES_DIR,
  loadSnapshots,
  runSingleSnapshot,
  runWithMajorityRetry,
  validateSnapshots,
  type SingleSnapshotResult,
  type SnapshotCase,
  type SnapshotVerdict,
} from "./lib";

const DEFAULT_MODEL = ANSWERER_TIERS[0];
const DEFAULT_CONCURRENCY = 5;

function usageHelp(): string {
  return [
    "usage: pnpm eval [options]",
    "",
    "options:",
    `  --model <id>        answerer model (default: ${DEFAULT_MODEL})`,
    "  --filter <substr>   only run snapshots whose id contains <substr> (case-insensitive)",
    `  --concurrency <n>   parallel snapshot workers (default: ${DEFAULT_CONCURRENCY})`,
    "  --no-retry          disable 2/3 majority retry on failed cases",
    "  --help              show this help",
  ].join("\n");
}

function pad(s: string, width: number): string {
  return s.length >= width ? s.slice(0, width) : s + " ".repeat(width - s.length);
}

function rpad(s: string, width: number): string {
  return s.length >= width ? s : " ".repeat(width - s.length) + s;
}

async function runPool<T, R>(items: readonly T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

interface AttemptOutcome {
  verdict: SnapshotVerdict | "error";
  ok: boolean;
  reason: string;
  cost: number;
  durationMs: number;
  usage: SingleSnapshotResult["usage"];
}

interface CaseSummary {
  tc: SnapshotCase;
  ok: boolean;
  verdict: SnapshotVerdict | "error";
  attempts: number;
  durationMs: number;
  cost: number;
  reason: string;
  usage: SingleSnapshotResult["usage"];
}

export function requireEvalEnv(env: Record<string, string | undefined> = process.env): { openRouterKey: string; jevKey: string } {
  const missing: string[] = [];
  if (!env.OPENROUTER_API_KEY) missing.push("OPENROUTER_API_KEY");
  if (!env.JEV_API_KEY) missing.push("JEV_API_KEY");
  if (missing.length > 0) {
    throw new Error(`Missing required environment variable(s): ${missing.join(", ")}`);
  }
  return { openRouterKey: env.OPENROUTER_API_KEY!, jevKey: env.JEV_API_KEY! };
}

export function filterSnapshots(cases: readonly SnapshotCase[], filter?: string): SnapshotCase[] {
  if (!filter) return [...cases];
  const needle = filter.toLowerCase();
  return cases.filter((c) => c.id.toLowerCase().includes(needle));
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  // pnpm passes a bare `--` through when invoked as `pnpm eval -- --filter ...`.
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  const { values } = parseArgs({
    args,
    allowNegative: true,
    options: {
      model: { type: "string", default: DEFAULT_MODEL },
      filter: { type: "string" },
      concurrency: { type: "string", default: String(DEFAULT_CONCURRENCY) },
      retry: { type: "boolean", default: true },
      help: { type: "boolean", default: false },
    },
  });

  if (values.help) {
    console.log(usageHelp());
    return;
  }

  const allCases = validateSnapshots(loadSnapshots());
  const selected = filterSnapshots(allCases, values.filter);
  if (selected.length === 0) {
    console.error(`No snapshot cases matched --filter ${JSON.stringify(values.filter)}`);
    process.exitCode = 1;
    return;
  }

  const { openRouterKey, jevKey } = requireEvalEnv();
  const model = values.model ?? DEFAULT_MODEL;
  const parsedConcurrency = Number(values.concurrency);
  const concurrency = Number.isFinite(parsedConcurrency) && parsedConcurrency >= 1 ? Math.floor(parsedConcurrency) : DEFAULT_CONCURRENCY;
  const retry = values.retry ?? true;

  const chat = new OpenRouterClient({ apiKey: openRouterKey, headers: { "X-Title": "Twenty Questions Eval" } });
  const jev = new TypeSafeJev(jevKey);

  // Preload frozen markdown articles once from disk (zero Wikipedia network calls).
  const articleCache = new Map<string, string>();
  for (const tc of selected) {
    if (!articleCache.has(tc.article)) {
      articleCache.set(tc.article, readFileSync(join(ARTICLES_DIR, tc.article), "utf8"));
    }
  }
  const readArticle = (filename: string) => {
    const text = articleCache.get(filename);
    if (text === undefined) throw new Error(`Article not loaded: ${filename}`);
    return text;
  };

  console.log(
    `Running ${selected.length} snapshot eval${selected.length === 1 ? "" : "s"} on ${model} (concurrency=${concurrency}, retry=${retry ? "2/3" : "off"})...\n`,
  );

  const wallStart = Date.now();
  const summaries = await runPool(selected, concurrency, async (tc): Promise<CaseSummary> => {
    const runAttempt = async (): Promise<AttemptOutcome> => {
      const started = Date.now();
      try {
        const res = await runSingleSnapshot(tc, { chat, jev, model, readArticle });
        return {
          verdict: res.verdict,
          ok: res.ok,
          reason: res.reason,
          cost: res.usage.cost,
          durationMs: res.durationMs,
          usage: res.usage,
        };
      } catch (e) {
        return {
          verdict: "error",
          ok: false,
          reason: (e as Error).message,
          cost: 0,
          durationMs: Date.now() - started,
          usage: emptyUsage(),
        };
      }
    };

    const agg = await runWithMajorityRetry(runAttempt, retry);
    const usage = emptyUsage();
    let durationMs = 0;
    for (const r of agg.results) {
      addUsage(usage, r.usage);
      durationMs += r.durationMs;
    }
    return {
      tc,
      ok: agg.ok,
      verdict: agg.final.verdict,
      attempts: agg.attempts,
      durationMs,
      cost: usage.cost,
      reason: agg.final.reason,
      usage,
    };
  });

  const wallSec = (Date.now() - wallStart) / 1000;
  const totalUsage = emptyUsage();
  for (const s of summaries) addUsage(totalUsage, s.usage);

  const idWidth = Math.max(10, ...summaries.map((s) => s.tc.id.length)) + 2;
  const expWidth = Math.max(10, ...summaries.map((s) => s.tc.expect.join("|").length)) + 2;
  const gotWidth = 18;

  const header = `${pad("STAT", 6)} ${pad("ID", idWidth)} ${pad("EXPECTED", expWidth)} ${pad("GOT", gotWidth)} ${rpad("ATT", 4)} ${rpad("MS", 7)} ${rpad("COST", 9)}`;
  console.log(header);
  console.log("-".repeat(header.length));
  for (const s of summaries) {
    const stat = s.ok ? "PASS" : "FAIL";
    const exp = s.tc.expect.join("|");
    console.log(
      `${pad(stat, 6)} ${pad(s.tc.id, idWidth)} ${pad(exp, expWidth)} ${pad(s.verdict, gotWidth)} ${rpad(String(s.attempts), 4)} ${rpad(String(s.durationMs), 7)} ${rpad(`$${s.cost.toFixed(4)}`, 9)}`,
    );
    if (!s.ok && s.reason) {
      console.log(`       reason: ${s.reason.replace(/\s+/g, " ").slice(0, 140)}`);
    }
  }

  const passed = summaries.filter((s) => s.ok).length;
  console.log(`\n${passed}/${summaries.length} passed, total $${totalUsage.cost.toFixed(4)}, ${wallSec.toFixed(1)}s`);

  if (passed < summaries.length) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (e) {
    console.error(`Error: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
