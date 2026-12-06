import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emptyUsage, type GameEvent, type GameResult } from "../src/engine/types";
import {
  type ViewContext,
  createViewer,
  filterGames,
  listRuns,
  loadRunGames,
  parseViewArgs,
  renderGame,
  runLoader,
  solveRates,
  viewMain,
} from "../src/bench/view";
import { leaderboard } from "../src/engine/scoring";

function game(o: { guesser: string; effort?: "low" | "high"; target: string; outcome: GameResult["outcome"]; events?: GameEvent[] }): GameResult {
  return {
    id: `${o.guesser.replace("/", "-")}${o.effort ? `--${o.effort}` : ""}__${o.target}__t1`,
    target: { id: o.target, title: o.target[0]!.toUpperCase() + o.target.slice(1), category: "place", revid: 7 },
    guesser: o.guesser,
    ...(o.effort ? { guesserEffort: o.effort } : {}),
    answerer: "anthropic/claude-haiku-5.5",
    revealCategory: true,
    outcome: o.outcome,
    ...(o.outcome === "forfeit" ? { forfeitBy: "guesser" as const } : {}),
    ...(o.outcome === "error" ? { reason: "upstream 502" } : {}),
    turnsUsed: o.events?.length ?? 20,
    events: o.events ?? [],
    usage: { guesser: { ...emptyUsage(), calls: 3, cost: 0.01 }, answerer: { ...emptyUsage(), calls: 4, cost: 0.02 }, judge: emptyUsage() },
    durationMs: 12_300,
    startedAt: "2026-12-01T00:00:00Z",
  };
}

const parisEvents: GameEvent[] = [
  {
    type: "question",
    turn: 1,
    question: "Is it in Europe?",
    answer: "yes",
    reason: "Capital of France [L2].",
    rejectedReplies: [],
    commands: [{ command: "grep -n France /article.md", output: "2:Paris is the capital of France." }],
    cited: [2],
    citedUnseen: [3],
    guesserReasoning: "Start with continents <first>.",
  },
  { type: "guess", turn: 2, guess: "Lyon", correct: false, method: "jev", probability: 0.12, guesserReasoning: "Maybe Lyon" },
  { type: "guess", turn: 3, guess: "Paris", correct: true, method: "alias" },
];

const games = [
  game({ guesser: "a/one", effort: "high", target: "paris", outcome: "won", events: parisEvents }),
  game({ guesser: "a/one", effort: "low", target: "paris", outcome: "lost" }),
  game({ guesser: "a/one", effort: "high", target: "tokyo", outcome: "forfeit" }),
  game({ guesser: "b/two", target: "tokyo", outcome: "error" }),
  game({ guesser: "b/two", target: "paris", outcome: "won" }),
];

describe("loading", () => {
  it("lists seasons and runs, and loads only game files from a run", () => {
    const root = mkdtempSync(join(tmpdir(), "bench-view-"));
    const run = join(root, "season-9", "pilot");
    mkdirSync(run, { recursive: true });
    mkdirSync(join(root, "season-9", "empty"));
    for (const g of games) writeFileSync(join(run, `${g.id}.json`), JSON.stringify(g));
    writeFileSync(join(run, "notes.json"), JSON.stringify({ hello: 1 }));
    writeFileSync(join(run, "half.json"), '{"id":');
    expect(listRuns(root)).toEqual([{ season: "season-9", runs: ["empty", "pilot"] }]);
    expect(listRuns(join(root, "nope"))).toEqual([]);
    const loaded = loadRunGames(run);
    expect(loaded.map((g) => g.id)).toEqual([...games.map((g) => g.id)].sort());
    expect(loadRunGames(join(root, "season-9", "empty"))).toEqual([]);
    expect(runLoader(run)()).toHaveLength(5);
  });

  it("parses args with private, full-1 defaults", () => {
    expect(parseViewArgs([])).toMatchObject({ isPrivate: true, run: "full-1", port: 5180 });
    expect(parseViewArgs(["--public", "--season", "season-1", "--run", "pilot", "--port", "0"])).toEqual({
      isPrivate: false,
      season: "season-1",
      run: "pilot",
      port: 0,
    });
    expect(() => parseViewArgs(["--public", "--private"])).toThrow();
  });

  it("lists what exists and serves nothing when the run is missing", async () => {
    const out: string[] = [];
    const server = await viewMain(["--public", "--season", "season-1", "--run", "no-such-run"], (m) => out.push(m));
    expect(server).toBeUndefined();
    expect(out[0]).toMatch(/No public run at .*no-such-run/);
    expect(out.join("\n")).toContain("--season season-1: --run pilot");
  });
});

describe("filtering and stats", () => {
  it("filters by guesser@effort, target and outcome", () => {
    expect(filterGames(games, { guesser: "a/one@high" })).toHaveLength(2);
    expect(filterGames(games, { target: "paris" })).toHaveLength(3);
    expect(filterGames(games, { outcome: "won" }).map((g) => g.guesser)).toEqual(["a/one", "b/two"]);
    expect(filterGames(games, { guesser: "b/two", target: "tokyo", outcome: "error" })).toHaveLength(1);
    expect(filterGames(games, {})).toHaveLength(5);
  });

  it("computes solve rate per target without errors, hardest first", () => {
    expect(solveRates(games)).toEqual([
      { id: "tokyo", title: "Tokyo", games: 1, wins: 0, rate: 0 },
      { id: "paris", title: "Paris", games: 3, wins: 2, rate: 2 / 3 },
    ]);
    expect(solveRates([games[3]!])[0]!.rate).toBeNull();
  });

  it("win rate per model comes from the leaderboard", () => {
    const rows = leaderboard(games);
    expect(rows.find((r) => r.guesser === "b/two")).toMatchObject({ games: 1, wins: 1, errors: 1 });
  });
});

describe("http", () => {
  const ctx: ViewContext = {
    label: "season-9 / pilot (public)",
    games: () => games,
    targets: new Map([
      ["paris", { id: "paris", title: "Paris", category: "place", tier: "easy", revid: 7 }],
      ["tokyo", { id: "tokyo", title: "Tokyo", category: "place", tier: "hard", revid: 6 }],
    ]),
    articleLines: (id) => (id === "paris" ? ["# Paris", "Paris is the capital of France.", "It has the Louvre."] : undefined),
  };
  const server = createViewer(ctx);
  let base = "";
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("serves the index with filters and stats", async () => {
    const res = await fetch(`${base}/?guesser=a%2Fone%40high&outcome=`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("2 of 5 games");
    expect(html).toContain('<option value="a/one@high" selected>');
    expect(html).toContain("Paris (place, easy)");
    expect(html).toContain("Win rate by guesser");
    expect(html).toContain("Solve rate by target");
    expect(html).toContain(`href="/game/${encodeURIComponent(games[0]!.id)}"`);
    expect(html).not.toContain(`/game/${encodeURIComponent(games[3]!.id)}"`);
  });

  it("serves a game transcript", async () => {
    const html = await (await fetch(`${base}/game/${encodeURIComponent(games[0]!.id)}`)).text();
    expect(html).toContain("Is it in Europe?");
    expect(html).toContain("Capital of France [L2].");
    expect(html).toContain("<b>L2</b> Paris is the capital of France.");
    expect(html).toContain("<b>L3</b> <span class=\"muted\">(not read)</span> It has the Louvre.");
    expect(html).toContain("Start with continents &lt;first&gt;.");
    expect(html).toContain("grep -n France /article.md");
    expect(html).toContain("Jev p=0.12");
    expect(html).toContain("alias match");
    expect(html).toContain("$0.0300");
    expect(html).toContain("12.3s");
  });

  it("skips cited line text when the article on disk is another revision", () => {
    const stale = renderGame({ ...ctx, targets: new Map([["paris", { id: "paris", title: "Paris", category: "place", revid: 8 }]]) }, games[0]!);
    expect(stale).toContain("Cited L2, L3 (not read)");
    expect(stale).not.toContain("capital of France.</li>");
  });

  it("shows forfeits and errors", async () => {
    const html = await (await fetch(`${base}/game/${encodeURIComponent(games[2]!.id)}`)).text();
    expect(html).toContain("forfeit (guesser)");
    const error = await (await fetch(`${base}/game/${encodeURIComponent(games[3]!.id)}`)).text();
    expect(error).toContain("upstream 502");
  });

  it("404s unknown games and refuses writes", async () => {
    expect((await fetch(`${base}/game/nope`)).status).toBe(404);
    expect((await fetch(`${base}/other`)).status).toBe(404);
    expect((await fetch(`${base}/`, { method: "POST" })).status).toBe(405);
  });

  it("says so when the run has no games", async () => {
    const empty = createViewer({ ...ctx, games: () => [] });
    await new Promise<void>((r) => empty.listen(0, "127.0.0.1", r));
    const html = await (await fetch(`http://127.0.0.1:${(empty.address() as AddressInfo).port}/`)).text();
    await new Promise<void>((r) => empty.close(() => r()));
    expect(html).toContain("No games in this run yet.");
  });
});
