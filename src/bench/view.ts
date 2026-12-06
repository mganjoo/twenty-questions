// `pnpm bench view`: a local, read-only browser viewer for benchmark transcripts.
// Plain server-rendered HTML from node:http, bound to 127.0.0.1. Never writes anything.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { formatGuesserKey, gameCost, leaderboard } from "../engine/scoring";
import type { GameEvent, GameResult, Target } from "../engine/types";
import { SEASON, paths } from "./config";

export interface ViewOptions {
  isPrivate: boolean;
  season: string;
  run: string;
  port: number;
}

export function parseViewArgs(argv: string[]): ViewOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      private: { type: "boolean", default: false },
      public: { type: "boolean", default: false },
      season: { type: "string", default: SEASON },
      run: { type: "string", default: "full-1" },
      port: { type: "string", default: "5180" },
    },
  });
  if (values.private && values.public) throw new Error("pick one of --private and --public");
  return { isPrivate: !values.public, season: values.season!, run: values.run!, port: Number(values.port) };
}

// Seasons and the runs in each, under a results root.
export function listRuns(root: string): Array<{ season: string; runs: string[] }> {
  if (!existsSync(root)) return [];
  const dirs = (dir: string) =>
    readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  return dirs(root).map((season) => ({ season, runs: dirs(join(root, season)) }));
}

const isGame = (x: unknown): x is GameResult =>
  typeof x === "object" && x !== null && typeof (x as GameResult).id === "string" && Array.isArray((x as GameResult).events);

export function loadRunGames(dir: string): GameResult[] {
  if (!existsSync(dir)) return [];
  const games: GameResult[] = [];
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    try {
      const g = JSON.parse(readFileSync(join(dir, f), "utf8"));
      if (isGame(g)) games.push(g);
    } catch {
      // A file mid-write by a running bench; it'll parse on the next reload.
    }
  }
  return games.sort((a, b) => a.id.localeCompare(b.id));
}

export type TargetInfo = Pick<Target, "id" | "title" | "category" | "tier" | "revid">;

export function loadTargetInfo(file: string): Map<string, TargetInfo> {
  if (!existsSync(file)) return new Map();
  const list = JSON.parse(readFileSync(file, "utf8")) as TargetInfo[];
  return new Map(list.map((t) => [t.id, t]));
}

export interface Filters {
  guesser?: string;
  target?: string;
  outcome?: string;
}

export const guesserKey = (g: GameResult) => formatGuesserKey(g.guesser, g.guesserEffort);

export function filterGames(games: GameResult[], f: Filters): GameResult[] {
  return games.filter(
    (g) => (!f.guesser || guesserKey(g) === f.guesser) && (!f.target || g.target.id === f.target) && (!f.outcome || g.outcome === f.outcome),
  );
}

export interface TargetSolveRate {
  id: string;
  title: string;
  games: number;
  wins: number;
  rate: number | null;
}

// Share of scored (non-error) games on each target that the guesser won, hardest first.
export function solveRates(games: GameResult[]): TargetSolveRate[] {
  const by = new Map<string, TargetSolveRate>();
  for (const g of games) {
    const row = by.get(g.target.id) ?? { id: g.target.id, title: g.target.title, games: 0, wins: 0, rate: null };
    by.set(g.target.id, row);
    if (g.outcome === "error") continue;
    row.games++;
    if (g.outcome === "won") row.wins++;
  }
  const rows = [...by.values()].map((r) => ({ ...r, rate: r.games ? r.wins / r.games : null }));
  return rows.sort((a, b) => (a.rate ?? 2) - (b.rate ?? 2) || a.title.localeCompare(b.title));
}

// ---------- HTML ----------

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const pct = (x: number | null) => (x === null ? "–" : `${Math.round(x * 100)}%`);
const usd = (x: number) => `$${x.toFixed(4)}`;
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const qs = (f: Filters) => {
  const p = new URLSearchParams(Object.entries(f).filter(([, v]) => v) as Array<[string, string]>).toString();
  return p ? `?${p}` : "";
};

const CSS = `
:root{--bg:#fbfbfa;--fg:#1d1d1b;--muted:#6b6b66;--line:#e3e2de;--card:#fff;--won:#1f7a3d;--lost:#a23b2a;--forfeit:#8a6a00;--error:#6b3fa0;--mark:#f4efe0}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--fg:#e8e7e3;--muted:#9a9993;--line:#2e2d2a;--card:#1e1e1c;--won:#6cc58b;--lost:#ee8a77;--forfeit:#e0c060;--error:#b99be6;--mark:#2c2a22}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 ui-sans-serif,system-ui,sans-serif}
main{max-width:1100px;margin:0 auto;padding:16px}a{color:inherit}h1{font-size:18px;margin:0 0 4px}h2{font-size:15px;margin:24px 0 8px}
.muted{color:var(--muted)}.wrap{overflow-x:auto}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:4px 8px;border-bottom:1px solid var(--line);vertical-align:top;white-space:nowrap}
th{font-weight:600;color:var(--muted);font-size:12px}td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
form.filters{display:flex;flex-wrap:wrap;gap:8px;align-items:end;margin:12px 0}form.filters label{display:flex;flex-direction:column;font-size:12px;color:var(--muted);gap:2px}
select,button{font:inherit;padding:4px 6px;max-width:100%}
.o-won{color:var(--won)}.o-lost{color:var(--lost)}.o-forfeit{color:var(--forfeit)}.o-error{color:var(--error)}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:16px}@media (max-width:760px){.cols{grid-template-columns:1fr}td,th{white-space:normal;padding:4px}}
.turn{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:8px 12px;margin:8px 0}
.turn .h{display:flex;gap:8px;align-items:baseline}.turn .t{color:var(--muted);font-size:12px;min-width:2.5em}
.a{font-weight:600;text-transform:uppercase;font-size:12px}.a-yes{color:var(--won)}.a-no{color:var(--lost)}
details{margin-top:4px}summary{cursor:pointer;color:var(--muted);font-size:12px}
pre{white-space:pre-wrap;word-break:break-word;margin:4px 0;font:12px/1.4 ui-monospace,monospace;background:var(--mark);padding:6px;border-radius:4px}
pre.prose{font:13px/1.45 ui-sans-serif,system-ui,sans-serif}.reason{margin-top:4px}.cite{list-style:none;padding:0;margin:4px 0;font-size:12px}.cite li{margin:2px 0}.cite b{font-variant-numeric:tabular-nums}
dl.meta{display:grid;grid-template-columns:max-content 1fr;gap:2px 12px;margin:8px 0}dl.meta dt{color:var(--muted)}dl.meta dd{margin:0}
`;

const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body><main>${body}</main></body></html>`;

export interface ViewContext {
  label: string;
  games: () => GameResult[];
  targets: Map<string, TargetInfo>;
  // Article lines for a target (1-based [L] numbers index into this), when the article is on disk.
  articleLines?: (targetId: string) => string[] | undefined;
}

const targetMeta = (ctx: ViewContext, g: GameResult) => {
  const t = ctx.targets.get(g.target.id);
  return [t?.category ?? g.target.category, t?.tier].filter(Boolean).join(", ");
};

const outcomeCell = (g: GameResult) =>
  `<span class="o-${g.outcome}">${g.outcome}${g.outcome === "forfeit" && g.forfeitBy ? ` (${g.forfeitBy})` : ""}</span>`;

export function renderIndex(ctx: ViewContext, f: Filters): string {
  const all = ctx.games();
  if (!all.length) return page(ctx.label, `<h1>${esc(ctx.label)}</h1><p>No games in this run yet.</p>`);
  const games = filterGames(all, f);
  const option = (value: string, label: string, sel?: string) =>
    `<option value="${esc(value)}"${value === sel ? " selected" : ""}>${esc(label)}</option>`;
  const guessers = [...new Set(all.map(guesserKey))].sort();
  const targets = [...new Map(all.map((g) => [g.target.id, g])).values()].sort((a, b) => a.target.title.localeCompare(b.target.title));
  const filters = `<form class="filters" method="get">
<label>Guesser<select name="guesser">${option("", "All")}${guessers.map((k) => option(k, k, f.guesser)).join("")}</select></label>
<label>Target<select name="target">${option("", "All")}${targets.map((g) => option(g.target.id, `${g.target.title} (${targetMeta(ctx, g)})`, f.target)).join("")}</select></label>
<label>Outcome<select name="outcome">${option("", "All")}${["won", "lost", "forfeit", "error"].map((o) => option(o, o, f.outcome)).join("")}</select></label>
<button>Filter</button>${qs(f) ? ` <a href="/">Clear</a>` : ""}</form>`;

  const models = leaderboard(games)
    .map(
      (r) =>
        `<tr><td><a href="/${qs({ ...f, guesser: formatGuesserKey(r.guesser, r.effort) })}">${esc(formatGuesserKey(r.guesser, r.effort))}</a></td><td class="n">${r.games}</td><td class="n">${r.wins}</td><td class="n">${pct(r.winRate)}</td><td class="n">${r.avgTurns.toFixed(1)}</td><td class="n">${r.forfeits}</td><td class="n">${r.errors}</td><td class="n">${usd(r.costPerGame)}</td></tr>`,
    )
    .join("");
  const solves = solveRates(games)
    .map(
      (r) =>
        `<tr><td><a href="/${qs({ ...f, target: r.id })}">${esc(r.title)}</a></td><td class="n">${r.games}</td><td class="n">${r.wins}</td><td class="n">${pct(r.rate)}</td></tr>`,
    )
    .join("");
  const rows = games
    .map(
      (g) =>
        `<tr><td><a href="/game/${encodeURIComponent(g.id)}">${esc(g.target.title)}</a> <span class="muted">${esc(targetMeta(ctx, g))}</span></td><td>${esc(guesserKey(g))}</td><td>${outcomeCell(g)}</td><td class="n">${g.turnsUsed}</td><td class="n">${usd(gameCost(g))}</td><td class="n">${secs(g.durationMs)}</td></tr>`,
    )
    .join("");
  return page(
    ctx.label,
    `<h1>${esc(ctx.label)}</h1><p class="muted">${games.length} of ${all.length} games</p>${filters}
<div class="cols"><div><h2>Win rate by guesser</h2><div class="wrap"><table><tr><th>Guesser</th><th class="n">Games</th><th class="n">Won</th><th class="n">Win</th><th class="n">Turns</th><th class="n">Forfeit</th><th class="n">Error</th><th class="n">$/game</th></tr>${models}</table></div></div>
<div><h2>Solve rate by target</h2><div class="wrap"><table><tr><th>Target</th><th class="n">Games</th><th class="n">Solved</th><th class="n">Rate</th></tr>${solves}</table></div></div></div>
<h2>Games</h2><div class="wrap"><table><tr><th>Target</th><th>Guesser</th><th>Outcome</th><th class="n">Turns</th><th class="n">Cost</th><th class="n">Time</th></tr>${rows}</table></div>`,
  );
}

function renderEvent(ctx: ViewContext, g: GameResult, e: GameEvent): string {
  if (e.type === "nudge") return `<div class="turn"><div class="h"><span class="t"></span><span class="muted">Nudge: ${esc(e.text)}</span></div></div>`;
  const reasoning = e.guesserReasoning ? `<details><summary>Guesser reasoning</summary><pre class="prose">${esc(e.guesserReasoning)}</pre></details>` : "";
  if (e.type === "guess") {
    const jev = e.method === "jev" ? `Jev${e.probability !== undefined ? ` p=${e.probability.toFixed(2)}` : ""}` : "alias match";
    return `<div class="turn"><div class="h"><span class="t">T${e.turn}</span><span>Guess: <b>${esc(e.guess)}</b></span><span class="a ${e.correct ? "a-yes" : "a-no"}">${e.correct ? "correct" : "wrong"}</span><span class="muted">${esc(jev)}</span></div>${reasoning}</div>`;
  }
  // Cited line text only when the article on disk is the revision this game was played on.
  const snap = ctx.targets.get(g.target.id)?.revid;
  const lines = snap !== undefined && snap === g.target.revid ? ctx.articleLines?.(g.target.id) : undefined;
  const cite = (n: number, unseen: boolean) =>
    `<li><b>L${n}</b>${unseen ? ' <span class="muted">(not read)</span>' : ""}${lines?.[n - 1] !== undefined ? ` ${esc(lines[n - 1])}` : ""}</li>`;
  const cited = [...e.cited.map((n) => [n, false] as const), ...e.citedUnseen.map((n) => [n, true] as const)];
  const cites = !cited.length
    ? ""
    : lines
      ? `<ul class="cite">${cited.map(([n, unseen]) => cite(n, unseen)).join("")}</ul>`
      : `<div class="cite muted">Cited ${cited.map(([n, unseen]) => `L${n}${unseen ? " (not read)" : ""}`).join(", ")}</div>`;
  const commands = e.commands.length
    ? `<details><summary>Answerer commands (${e.commands.length})</summary>${e.commands.map((c) => `<pre>$ ${esc(c.command)}\n${esc(c.output)}</pre>`).join("")}</details>`
    : "";
  const rejected = e.rejectedReplies.length ? `<details><summary>Rejected replies (${e.rejectedReplies.length})</summary>${e.rejectedReplies.map((r) => `<pre>${esc(r)}</pre>`).join("")}</details>` : "";
  return `<div class="turn"><div class="h"><span class="t">T${e.turn}</span><span>${esc(e.question)}</span><span class="a a-${esc(e.answer)}">${esc(e.answer)}</span></div>
<div class="reason muted">${esc(e.reason || e.note || "")}</div>${cites}${reasoning}${commands}${rejected}</div>`;
}

export function renderGame(ctx: ViewContext, g: GameResult): string {
  const usage = (["guesser", "answerer", "judge"] as const)
    .map((side) => {
      const u = g.usage[side];
      return `<tr><td>${side}</td><td class="n">${u.calls}</td><td class="n">${u.promptTokens}</td><td class="n">${u.cachedTokens}</td><td class="n">${u.completionTokens}</td><td class="n">${usd(u.cost)}</td></tr>`;
    })
    .join("");
  const revUrl = g.target.revid ? `https://en.wikipedia.org/w/index.php?oldid=${g.target.revid}` : undefined;
  const title = revUrl ? `<a href="${esc(revUrl)}">${esc(g.target.title)}</a>` : esc(g.target.title);
  return page(
    `${g.target.title} · ${guesserKey(g)}`,
    `<p><a href="/">← ${esc(ctx.label)}</a></p><h1>${title} <span class="muted">${esc(targetMeta(ctx, g))}</span></h1>
<dl class="meta"><dt>Guesser</dt><dd>${esc(guesserKey(g))}</dd><dt>Answerer</dt><dd>${esc(g.answerer)}</dd><dt>Outcome</dt><dd>${outcomeCell(g)} in ${g.turnsUsed} turns</dd>${g.reason ? `<dt>Reason</dt><dd>${esc(g.reason)}</dd>` : ""}<dt>Category shown</dt><dd>${g.revealCategory ? "yes" : "no"}</dd><dt>Started</dt><dd>${esc(g.startedAt)}</dd><dt>Duration</dt><dd>${secs(g.durationMs)}</dd><dt>Game</dt><dd class="muted">${esc(g.id)}</dd></dl>
<div class="wrap"><table><tr><th>Side</th><th class="n">Calls</th><th class="n">Prompt</th><th class="n">Cached</th><th class="n">Output</th><th class="n">Cost</th></tr>${usage}<tr><td><b>total</b></td><td></td><td></td><td></td><td></td><td class="n"><b>${usd(gameCost(g))}</b></td></tr></table></div>
<h2>Transcript</h2>${g.events.map((e) => renderEvent(ctx, g, e)).join("")}`,
  );
}

// ---------- server ----------

export function createViewer(ctx: ViewContext): Server {
  return createServer((req, res) => {
    const send = (status: number, html: string) => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    };
    if (req.method !== "GET") return send(405, page("Not allowed", "<p>Read-only.</p>"));
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/favicon.ico") {
        res.writeHead(204);
        return res.end();
      }
      if (url.pathname === "/") {
        const p = url.searchParams;
        return send(200, renderIndex(ctx, { guesser: p.get("guesser") ?? "", target: p.get("target") ?? "", outcome: p.get("outcome") ?? "" }));
      }
      const m = /^\/game\/([^/]+)$/.exec(url.pathname);
      const game = m && ctx.games().find((g) => g.id === decodeURIComponent(m[1]!));
      if (game) return send(200, renderGame(ctx, game));
      return send(404, page("Not found", `<p>Not found. <a href="/">Back</a></p>`));
    } catch (e) {
      return send(500, page("Error", `<pre>${esc(e instanceof Error ? e.message : e)}</pre>`));
    }
  });
}

// Reloads a run directory's games whenever the directory changes (a bench still writing to it).
export function runLoader(dir: string): () => GameResult[] {
  let stamp = -1;
  let games: GameResult[] = [];
  return () => {
    const now = existsSync(dir) ? statSync(dir).mtimeMs : 0;
    if (now !== stamp) {
      games = loadRunGames(dir);
      stamp = now;
    }
    return games;
  };
}

export function articleLoader(dir: string): (id: string) => string[] | undefined {
  const cache = new Map<string, string[] | undefined>();
  return (id) => {
    if (!cache.has(id)) {
      const file = join(dir, `${id}.md`);
      cache.set(id, existsSync(file) ? readFileSync(file, "utf8").split("\n") : undefined);
    }
    return cache.get(id);
  };
}

export async function viewMain(argv: string[], log: (msg: string) => void = console.log): Promise<Server | undefined> {
  const o = parseViewArgs(argv);
  const kind = o.isPrivate ? "private" : "public";
  const dir = paths.results(o.isPrivate, o.run, o.season);
  if (!existsSync(dir)) {
    log(`No ${kind} run at ${dir}`);
    const runs = listRuns(paths.resultsRoot(o.isPrivate));
    if (!runs.length) log(`No ${kind} results yet.`);
    else for (const s of runs) log(`  --season ${s.season}: ${s.runs.length ? s.runs.map((r) => `--run ${r}`).join(", ") : "(no runs)"}`);
    return undefined;
  }
  const ctx: ViewContext = {
    label: `${o.season} / ${o.run} (${kind})`,
    games: runLoader(dir),
    targets: loadTargetInfo(o.isPrivate ? paths.privateTargets : paths.publicTargets),
    articleLines: articleLoader(paths.articles(o.isPrivate)),
  };
  const server = createViewer(ctx);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, "127.0.0.1", resolve);
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : o.port;
  log(`${ctx.games().length} games from ${dir}`);
  log(`http://127.0.0.1:${port}/`);
  return server;
}
