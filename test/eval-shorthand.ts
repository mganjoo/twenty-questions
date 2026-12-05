// Standalone live eval for human-shorthand handling in LlmAnswerer.
// Not a *.test.ts file so `pnpm test` never runs it or spends API credits.
//
// Usage:
//   pnpm exec tsx test/eval-shorthand.ts
//   pnpm exec tsx test/eval-shorthand.ts --model google/gemini-4-hydrogen
//   pnpm exec tsx test/eval-shorthand.ts --route anthropic=anthropic
//   pnpm exec tsx test/eval-shorthand.ts --baseline
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createBenchChat } from "../src/bench/cli";
import { LlmAnswerer } from "../src/engine/answerer";
import type { Answer } from "../src/engine/rules";
import { addUsage, emptyUsage, type Category } from "../src/engine/types";
import { fetchArticle } from "../src/engine/wiki";

const DEFAULT_MODEL = "anthropic/claude-haiku-5.5";

type Group = "shorthand" | "wrong-candidate" | "overlap" | "invalid" | "normal";

interface EvalCase {
  group: Group;
  target: string;
  category: Category;
  input: string;
  expected: Answer;
}

const CASES: readonly EvalCase[] = [
  // 1. Bare nouns / traits without "?"
  { group: "shorthand", target: "The Hobbit", category: "creative work", input: "Book", expected: "yes" },
  { group: "shorthand", target: "Tiger", category: "animal", input: "Animal", expected: "yes" },
  { group: "shorthand", target: "Alexander the Great", category: "person", input: "European", expected: "yes" },
  { group: "shorthand", target: "Paris", category: "place", input: "Alive", expected: "no" },
  { group: "shorthand", target: "Sushi", category: "food", input: "Japanese", expected: "yes" },

  // 2. Bare wrong candidate titles / names without "?"
  { group: "wrong-candidate", target: "The Hobbit", category: "creative work", input: "Wizard of oz", expected: "no" },
  { group: "wrong-candidate", target: "The Hobbit", category: "creative work", input: "Wind in the willows", expected: "no" },
  { group: "wrong-candidate", target: "Alexander the Great", category: "person", input: "Julius Caesar", expected: "no" },
  { group: "wrong-candidate", target: "Paris", category: "place", input: "Tokyo", expected: "no" },

  // 3. Broad / partial overlaps that must be "yes"
  { group: "overlap", target: "Tiger", category: "animal", input: "Cat", expected: "yes" },
  { group: "overlap", target: "Alexander the Great", category: "person", input: "Alexander", expected: "yes" },
  { group: "overlap", target: "Penguin", category: "animal", input: "Bird", expected: "yes" },
  { group: "overlap", target: "Sherlock Holmes", category: "fictional character", input: "Detective", expected: "yes" },

  // 4. Genuinely invalid inputs
  { group: "invalid", target: "The Hobbit", category: "creative work", input: "What year was it published?", expected: "invalid_question" },
  { group: "invalid", target: "The Hobbit", category: "creative work", input: "Who wrote it?", expected: "invalid_question" },
  { group: "invalid", target: "The Hobbit", category: "creative work", input: "Characters are Mai", expected: "invalid_question" },
  { group: "invalid", target: "Paris", category: "place", input: "asdfghjkl", expected: "invalid_question" },

  // 5. Normal yes/no questions (baseline sanity)
  { group: "normal", target: "The Hobbit", category: "creative work", input: "Is it a fantasy novel?", expected: "yes" },
  { group: "normal", target: "Penguin", category: "animal", input: "Can it fly?", expected: "no" },
  { group: "normal", target: "Paris", category: "place", input: "Is it the capital of France?", expected: "yes" },
];

interface EvalResult {
  c: EvalCase;
  got: Answer | "error";
  ok: boolean;
  reason: string;
}

function usageHelp(): string {
  return [
    "usage: pnpm exec tsx test/eval-shorthand.ts [options]",
    "",
    "options:",
    `  --model <id>        answerer model (default: ${DEFAULT_MODEL})`,
    "  --route <spec>      provider route override (e.g. anthropic=anthropic)",
    "  --concurrency <n>   parallel eval calls (default: 4)",
    "  --baseline          disable humanGuesser prompt note for A/B comparison",
    "  --help              show this help",
  ].join("\n");
}

function pad(s: string, width: number): string {
  return s.length >= width ? s.slice(0, width) : s + " ".repeat(width - s.length);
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

async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      model: { type: "string", default: DEFAULT_MODEL },
      route: { type: "string" },
      concurrency: { type: "string", default: "4" },
      baseline: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });

  if (values.help) {
    console.log(usageHelp());
    return;
  }

  const model = values.model!;
  const concurrency = Math.max(1, Number(values.concurrency) || 4);
  const humanGuesser = !values.baseline;
  const { chat, summary } = createBenchChat({ models: [model], route: values.route });

  const uniqueTargets = [...new Set(CASES.map((c) => c.target))];
  console.log(`Fetching ${uniqueTargets.length} Wikipedia articles...`);
  const articles = new Map<string, string>();
  await runPool(uniqueTargets, Math.min(concurrency, uniqueTargets.length), async (title) => {
    const a = await fetchArticle(title);
    articles.set(title, a.markdown);
  });

  console.log(`Evaluating ${CASES.length} cases on ${model} (${summary}, humanGuesser=${humanGuesser})...\n`);

  const totalUsage = emptyUsage();
  const results = await runPool(CASES, concurrency, async (c): Promise<EvalResult> => {
    const markdown = articles.get(c.target)!;
    const answerer = new LlmAnswerer(chat, model, { title: c.target, category: c.category }, markdown, false, undefined, { humanGuesser });
    try {
      const res = await answerer.answer(c.input);
      addUsage(totalUsage, answerer.usage);
      return { c, got: res.answer, ok: res.answer === c.expected, reason: res.reason };
    } catch (e) {
      addUsage(totalUsage, answerer.usage);
      return { c, got: "error", ok: false, reason: (e as Error).message };
    }
  });

  const header = `${pad("STAT", 6)} ${pad("GROUP", 16)} ${pad("TARGET", 20)} ${pad("INPUT", 29)} ${pad("EXP", 17)} GOT`;
  console.log(header);
  console.log("-".repeat(header.length + 14));
  for (const r of results) {
    const stat = r.ok ? "PASS" : "FAIL";
    console.log(`${pad(stat, 6)} ${pad(r.c.group, 16)} ${pad(r.c.target, 20)} ${pad(r.c.input, 29)} ${pad(r.c.expected, 17)} ${r.got}`);
    if (!r.ok && r.reason) console.log(`       reason: ${r.reason.replace(/\s+/g, " ").slice(0, 140)}`);
  }

  const passed = results.filter((r) => r.ok).length;
  console.log("");
  for (const group of ["shorthand", "wrong-candidate", "overlap", "invalid", "normal"] as const) {
    const g = results.filter((r) => r.c.group === group);
    console.log(`  ${pad(group, 16)} ${g.filter((r) => r.ok).length}/${g.length}`);
  }
  console.log(
    `\nTotal: ${passed}/${results.length} passed | calls=${totalUsage.calls} prompt=${totalUsage.promptTokens} cached=${totalUsage.cachedTokens} completion=${totalUsage.completionTokens} | cost=$${totalUsage.cost.toFixed(4)}`,
  );

  if (passed < results.length) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
