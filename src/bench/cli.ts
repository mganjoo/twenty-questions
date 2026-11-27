import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { checkAnswers } from "../engine/accuracy";
import { TypeSafeJev } from "../engine/jev";
import { classifyCategory } from "../engine/judge";
import { OpenRouterClient } from "../engine/openrouter";
import { leaderboard } from "../engine/scoring";
import { annualViews, fetchArticle, fetchRedirects } from "../engine/wiki";
import { GUESSERS, SEASON, paths } from "./config";
import { type Job, runJobs } from "./runner";
import { articlePath, loadArticle, loadResults, loadTargets, saveTargets, writeJson } from "./store";

const env = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function snapshot(force: boolean) {
  const targets = loadTargets();
  const jev = new TypeSafeJev(env("JEV_API_KEY"));
  for (const t of targets) {
    if (t.revid && existsSync(articlePath(t)) && !force) continue;
    const article = await fetchArticle(t.title);
    t.title = article.title;
    t.revid = article.revid;
    t.redirects = await fetchRedirects(article.title);
    t.annualViews = await annualViews(article.title, 2026).catch(() => t.annualViews);
    const c = await classifyCategory(jev, article.title, article.summary);
    t.jevCategory = c.category ?? "unsupported";
    t.jevConfidence = c.confidence;
    mkdirSync(paths.articles(t.private), { recursive: true });
    writeFileSync(articlePath(t), article.markdown);
    const flag = t.jevCategory === t.category ? "" : `   <-- Jev says ${t.jevCategory}`;
    console.log(`${t.id.padEnd(22)} rev ${t.revid}  ${String(t.redirects.length).padStart(3)} redirects  ${article.markdown.split("\n").length} lines${flag}`);
    saveTargets(targets);
    await sleep(500);
  }
}

async function run(args: { run: string; guessers?: string; targets?: string; trials: number; budget: number; concurrency: number }) {
  const all = loadTargets();
  const targets = args.targets ? args.targets.split(",").map((id) => all.find((t) => t.id === id) ?? fail(`unknown target ${id}`)) : all;
  const guessers = args.guessers ? args.guessers.split(",") : [...GUESSERS];
  const jobs: Job[] = [];
  for (let trial = 1; trial <= args.trials; trial++)
    for (const target of targets) for (const guesser of guessers) jobs.push({ target, guesser, trial });
  console.log(`${jobs.length} games, budget $${args.budget}, concurrency ${args.concurrency}`);
  const chat = new OpenRouterClient({ apiKey: env("OPENROUTER_API_KEY"), headers: { "X-Title": "Twenty Questions Benchmark" } });
  const r = await runJobs({ run: args.run, jobs, budget: args.budget, concurrency: args.concurrency, chat, jev: new TypeSafeJev(env("JEV_API_KEY")) });
  console.log(`\nspent $${r.spent.toFixed(2)} on ${r.results.length} games${r.stoppedForBudget ? " (stopped: budget reached)" : ""}`);
}

function fail(msg: string): never {
  throw new Error(msg);
}

function aggregate(runName: string) {
  const results = loadResults(runName);
  const rows = leaderboard(results);
  const targets = loadTargets();
  const out = join(paths.webData, SEASON, runName);
  const publicGames = results.filter((r) => !r.private);
  writeJson(join(out, "leaderboard.json"), {
    season: SEASON,
    run: runName,
    generatedAt: new Date().toISOString(),
    answerer: results[0]?.answerer,
    games: results.length,
    rows,
    replays: publicGames.map(({ id, guesser, target, outcome, turnsUsed }) => ({ id, guesser, target, outcome, turnsUsed })),
    privateTargets: targets.filter((t) => t.private).length,
  });
  for (const g of publicGames) writeJson(join(out, "games", `${g.id}.json`), { ...g, private: undefined });
  writeJson(join(paths.webData, "index.json"), { latest: { season: SEASON, run: runName } });
  for (const r of rows) {
    console.log(
      `${r.guesser.padEnd(28)} win ${(r.winRate * 100).toFixed(0).padStart(3)}%  turns ${r.avgTurnsOnWins?.toFixed(1) ?? " - "}  score ${r.score.toFixed(2)}  $${r.costPerGame.toFixed(3)}/game  forfeits ${r.forfeits} errors ${r.errors}`,
    );
  }
}

async function accuracy(runName: string, fraction: number) {
  const results = loadResults(runName).filter((r) => r.outcome !== "error");
  const targets = new Map(loadTargets().map((t) => [t.id, t]));
  const articles = new Map([...targets.values()].filter((t) => existsSync(articlePath(t))).map((t) => [t.id, loadArticle(t)]));
  const r = await checkAnswers(new TypeSafeJev(env("JEV_API_KEY")), results, articles, fraction);
  writeJson(join(paths.webData, SEASON, runName, "accuracy.json"), { errorRate: r.errorRate, checked: r.checks.length, cost: r.usage.cost });
  writeJson(join(paths.results(true, runName), "..", `${runName}-accuracy-detail.json`), r.checks);
  console.log(`checked ${r.checks.length} answers, Jev disagrees on ${((r.errorRate ?? 0) * 100).toFixed(1)}%, cost $${r.usage.cost.toFixed(4)}`);
  for (const c of r.checks.filter((c) => !c.agrees)) console.log(`  ${c.gameId} T${c.turn}: ${c.question} -> ${c.answer}, Jev ${c.jevAnswer} (${c.jevConfidence.toFixed(2)})`);
}

const [cmd, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: {
    run: { type: "string", default: "main" },
    guessers: { type: "string" },
    targets: { type: "string" },
    trials: { type: "string", default: "2" },
    budget: { type: "string" },
    concurrency: { type: "string", default: "4" },
    fraction: { type: "string", default: "0.1" },
    force: { type: "boolean", default: false },
  },
});

switch (cmd) {
  case "snapshot":
    await snapshot(values.force!);
    break;
  case "run":
    if (!values.budget) fail("--budget is required");
    await run({ run: values.run!, guessers: values.guessers, targets: values.targets, trials: Number(values.trials), budget: Number(values.budget), concurrency: Number(values.concurrency) });
    break;
  case "aggregate":
    aggregate(values.run!);
    break;
  case "accuracy":
    await accuracy(values.run!, Number(values.fraction));
    break;
  default:
    console.log("usage: bench snapshot | run --budget N [--run name --guessers a,b --targets x,y --trials 2] | aggregate | accuracy");
}

