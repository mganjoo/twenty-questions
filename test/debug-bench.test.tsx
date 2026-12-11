import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { emptyUsage, type GameEvent, type GameResult } from "../src/engine/types";
import { summarizeBenchGames, type BenchGameRow, type BenchRunSummary, type GameListing, type LiveGameListing, type SiteGamesResponse } from "../src/server/archive";
import type { FeedbackRow } from "../src/server/feedback";
import {
  benchFacets,
  benchGameHref,
  benchGamesUrl,
  benchGameUrl,
  benchHref,
  loadBenchGame,
  loadBenchGames,
  loadBenchRuns,
  parseBenchQuery,
  sortBenchGames,
  loadSiteGames,
  parseDebugRoute,
  resolveBenchRun,
} from "../web/src/lib/debug";
import { BenchGameView, BenchListView, ReportsView, SiteListView } from "../web/src/screens/Debug";

function makeRow(o: {
  id?: string;
  guesser: string;
  effort?: string | null;
  targetId: string;
  targetTitle: string;
  category?: string;
  tier?: string | null;
  outcome: GameResult["outcome"];
  turns?: number;
  guesserCost?: number;
  answererCost?: number;
  judgeCost?: number;
  durationMs?: number;
}): BenchGameRow {
  return {
    season: "season-3",
    run: "full-1",
    id: o.id ?? `${o.guesser.replace("/", "-")}${o.effort ? `--${o.effort}` : ""}__${o.targetId}__t1`,
    started_at: "2026-12-01T00:00:00Z",
    target_id: o.targetId,
    target_title: o.targetTitle,
    target_category: o.category ?? "place",
    target_tier: o.tier ?? null,
    guesser: o.guesser,
    guesser_effort: o.effort ?? null,
    answerer: "anthropic/claude-haiku-5.5",
    outcome: o.outcome,
    turns_used: o.turns ?? 12,
    guesser_cost_usd: o.guesserCost ?? 0.01,
    answerer_cost_usd: o.answererCost ?? 0.018,
    judge_cost_usd: o.judgeCost ?? 0.002,
    duration_ms: o.durationMs ?? 12_300,
  };
}

const sampleRuns: BenchRunSummary[] = [
  { season: "season-3", run: "full-1", games: 5 },
  { season: "season-1", run: "pilot", games: 14 },
];

const sampleRows: BenchGameRow[] = [
  makeRow({ guesser: "a/one", effort: "high", targetId: "paris", targetTitle: "Paris", tier: "easy", outcome: "won", turns: 3 }),
  makeRow({ guesser: "a/one", effort: "low", targetId: "paris", targetTitle: "Paris", tier: "easy", outcome: "lost", turns: 20 }),
  makeRow({ guesser: "a/one", effort: "high", targetId: "tokyo", targetTitle: "Tokyo", tier: "hard", outcome: "forfeit", turns: 7 }),
  makeRow({ guesser: "b/two", targetId: "tokyo", targetTitle: "Tokyo", tier: "hard", outcome: "error", turns: 0 }),
  makeRow({ guesser: "b/two", targetId: "paris", targetTitle: "Paris", tier: "easy", outcome: "won", turns: 9 }),
];

const sampleEvents: GameEvent[] = [
  { type: "nudge", text: "Please call ask_question." },
  {
    type: "question",
    turn: 1,
    question: "Is it in Europe?",
    answer: "yes",
    reason: "Capital of France [L2].",
    rejectedReplies: ["Maybe, let me check."],
    commands: [{ command: "grep -n France /article.md", output: "2:Paris is the capital of France." }],
    cited: [2],
    citedUnseen: [3],
    guesserReasoning: "Start with continents <first>.",
  },
  { type: "guess", turn: 2, guess: "Lyon", correct: false, method: "jev", probability: 0.12, guesserReasoning: "Try Lyon first." },
  { type: "guess", turn: 3, guess: "Paris", correct: true, method: "alias" },
];

const sampleGame: GameResult = {
  id: sampleRows[0]!.id,
  target: { id: "paris", title: "Paris", category: "place", revid: 7 },
  guesser: "a/one",
  guesserEffort: "high",
  answerer: "anthropic/claude-haiku-5.5",
  revealCategory: true,
  outcome: "won",
  turnsUsed: 3,
  events: sampleEvents,
  usage: {
    guesser: { calls: 3, promptTokens: 1200, cachedTokens: 400, completionTokens: 250, cost: 0.01 },
    answerer: { calls: 4, promptTokens: 2100, cachedTokens: 900, completionTokens: 180, cost: 0.018 },
    judge: { calls: 1, promptTokens: 100, cachedTokens: 0, completionTokens: 10, cost: 0.002 },
  },
  durationMs: 12_300,
  startedAt: "2026-12-01T00:00:00Z",
};

describe("debug bench routing & URL helpers", () => {
  it("parses site, reports, game, bench list, and bench game routes", () => {
    expect(parseDebugRoute("")).toEqual({
      view: "site",
      query: { q: undefined, guesser: undefined, outcome: undefined, category: undefined, sort: undefined, dir: undefined },
    });
    expect(parseDebugRoute("reports")).toEqual({ view: "reports" });
    expect(parseDebugRoute("0b8a3c52-1f2e-4c8b-9a0d-2e5f6a7b8c9d")).toEqual({
      view: "game",
      id: "0b8a3c52-1f2e-4c8b-9a0d-2e5f6a7b8c9d",
      query: { q: undefined, guesser: undefined, outcome: undefined, category: undefined, sort: undefined, dir: undefined },
    });
    expect(parseDebugRoute("bench")).toEqual({
      view: "bench",
      query: { season: undefined, run: undefined, guesser: undefined, target: undefined, outcome: undefined, category: undefined, tier: undefined },
    });
    expect(parseDebugRoute("bench?season=season-3&run=full-1&guesser=a%2Fone%40high&outcome=won&tier=easy")).toEqual({
      view: "bench",
      query: { season: "season-3", run: "full-1", guesser: "a/one@high", target: undefined, outcome: "won", category: undefined, tier: "easy" },
    });
    expect(parseDebugRoute("bench/season-3/full-1/a-one--high__paris__t1?outcome=won")).toEqual({
      view: "benchGame",
      season: "season-3",
      run: "full-1",
      id: "a-one--high__paris__t1",
      query: { outcome: "won" },
    });
  });

  it("builds bench hrefs and API URLs with encoded parameters", () => {
    expect(benchHref({ season: "season-3", run: "full-1", guesser: "a/one@high", outcome: "won" })).toBe(
      "/debug/bench?season=season-3&run=full-1&guesser=a%2Fone%40high&outcome=won",
    );
    expect(benchGameHref("season-3", "full-1", "a/one@high__paris", { outcome: "won" })).toBe(
      "/debug/bench/season-3/full-1/a%2Fone%40high__paris?outcome=won",
    );
    expect(benchGamesUrl("season-3", "full-1", { guesser: "a/one@high", tier: "hard" })).toBe(
      "/api/debug/bench/games?season=season-3&run=full-1&guesser=a%2Fone%40high&tier=hard",
    );
    expect(benchGameUrl("season-3", "full-1", "g1")).toBe("/api/debug/bench/game?season=season-3&run=full-1&id=g1");
    expect(resolveBenchRun(sampleRuns, { season: "season-1", run: "pilot" })).toEqual(sampleRuns[1]);
    expect(resolveBenchRun(sampleRuns, {})).toEqual(sampleRuns[0]);
    expect(resolveBenchRun([], {})).toBeNull();
  });
});

describe("bench games sorting", () => {
  const rows = [
    makeRow({ id: "c", guesser: "b/two", targetId: "x", targetTitle: "zebra", outcome: "won", turns: 5, guesserCost: 0.05, durationMs: 3000 }),
    makeRow({ id: "a", guesser: "A/one", targetId: "y", targetTitle: "Apple", outcome: "lost", turns: 9, guesserCost: 0.01, durationMs: 9000 }),
    makeRow({ id: "b", guesser: "a/one", effort: "low", targetId: "y", targetTitle: "apple", outcome: "lost", turns: 9, guesserCost: 0.01, durationMs: 9000 }),
  ];
  const ids = (r: BenchGameRow[]) => r.map((x) => x.id);

  it("parses and builds sort/dir, dropping invalid and default values", () => {
    expect(parseBenchQuery("sort=cost&dir=asc")).toMatchObject({ sort: "cost", dir: "asc" });
    expect(parseBenchQuery("sort=bogus&dir=asc")).toMatchObject({ sort: undefined, dir: undefined });
    expect(parseBenchQuery("dir=asc")).toMatchObject({ sort: undefined, dir: undefined });
    expect(benchHref({ season: "s", run: "r", sort: "cost", dir: "asc" })).toBe("/debug/bench?season=s&run=r&sort=cost&dir=asc");
    expect(benchHref({ sort: "cost", dir: "desc" })).toBe("/debug/bench?sort=cost");
    expect(benchHref({ dir: "asc" })).toBe("/debug/bench");
    expect(benchGameHref("s", "r", "g", { outcome: "won", sort: "turns", dir: "asc" })).toBe("/debug/bench/s/r/g?outcome=won&sort=turns&dir=asc");
    expect(benchGamesUrl("s", "r", { tier: "easy" })).not.toContain("sort");
    expect(parseDebugRoute("bench/s/r/g?sort=time&dir=asc")).toMatchObject({ view: "benchGame", query: { sort: "time", dir: "asc" } });
  });

  it("keeps API order when unsorted and sorts every column both ways with id tiebreak", () => {
    expect(ids(sortBenchGames(rows))).toEqual(["c", "a", "b"]);
    expect(ids(sortBenchGames(rows, "target"))).toEqual(["a", "b", "c"]);
    expect(ids(sortBenchGames(rows, "target", "desc"))).toEqual(["c", "a", "b"]);
    expect(ids(sortBenchGames(rows, "guesser"))).toEqual(["a", "b", "c"]);
    expect(ids(sortBenchGames(rows, "guesser", "desc"))).toEqual(["c", "b", "a"]);
    expect(ids(sortBenchGames(rows, "outcome"))).toEqual(["a", "b", "c"]);
    expect(ids(sortBenchGames(rows, "outcome", "desc"))).toEqual(["c", "a", "b"]);
    expect(ids(sortBenchGames(rows, "turns"))).toEqual(["a", "b", "c"]);
    expect(ids(sortBenchGames(rows, "turns", "asc"))).toEqual(["c", "a", "b"]);
    expect(ids(sortBenchGames(rows, "cost"))).toEqual(["c", "a", "b"]);
    expect(ids(sortBenchGames(rows, "cost", "asc"))).toEqual(["a", "b", "c"]);
    expect(ids(sortBenchGames(rows, "time"))).toEqual(["a", "b", "c"]);
    expect(ids(sortBenchGames(rows, "time", "asc"))).toEqual(["c", "a", "b"]);
  });

  it("renders sortable headers and sorted rows in BenchListView", () => {
    const runs = { kind: "ok", data: { runs: sampleRuns } } as const;
    const games = { kind: "ok", data: { season: "season-3", run: "full-1", games: rows, summary: summarizeBenchGames(rows) } } as const;
    const html = renderToStaticMarkup(createElement(BenchListView, { runs, games, query: { sort: "turns", dir: "asc" } }));
    for (const label of ["Target", "Guesser", "Outcome", "Turns", "Cost", "Time"]) expect(html).toContain(`<span class="dbg-sort-label">${label}</span>`);
    expect(html).toContain('aria-sort="ascending"');
    expect(html.match(/aria-sort="none"/g)?.length).toBe(5);
    expect(html).toContain('href="/debug/bench/season-3/full-1/c?sort=turns&amp;dir=asc"');
    const order = ["/full-1/c?", "/full-1/a?", "/full-1/b?"].map((k) => html.indexOf(k));
    expect(order).toEqual([...order].sort((x, y) => x - y));
    expect(order.every((i) => i > 0)).toBe(true);
  });
});

describe("Debug Bench UI with mocked fetch", () => {
  it("loads runs list and renders unfiltered summaries and games table", async () => {
    const requested: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      requested.push(url);
      expect(init?.redirect).toBe("manual");
      if (url === "/api/debug/bench/runs") {
        return Response.json({ runs: sampleRuns });
      }
      if (url === "/api/debug/bench/games?season=season-3&run=full-1") {
        return Response.json({ season: "season-3", run: "full-1", games: sampleRows, summary: summarizeBenchGames(sampleRows) });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    };

    const runs = await loadBenchRuns(mockFetch);
    const games = await loadBenchGames("season-3", "full-1", {}, mockFetch);
    expect(requested).toEqual(["/api/debug/bench/runs", "/api/debug/bench/games?season=season-3&run=full-1"]);

    const html = renderToStaticMarkup(createElement(BenchListView, { runs, games, query: {} }));

    // Top navigation
    expect(html).toContain('href="/debug"');
    expect(html).toContain('href="/debug/reports"');
    expect(html).toContain('href="/debug/bench"');
    expect(html).toContain('aria-current="page"');

    // Run selector and filter options
    expect(html).toContain("season-3 / full-1 (5)");
    expect(html).toContain("season-1 / pilot (14)");
    expect(html).toContain("a/one@high");
    expect(html).toContain("a/one@low");
    expect(html).toContain("b/two");
    expect(html).toContain("Paris (place, easy)");
    expect(html).toContain("Tokyo (place, hard)");
    expect(html).toContain(">easy<");
    expect(html).toContain(">hard<");
    expect(html).toContain("5 games");
    expect(html).not.toContain(">Clear<");

    // Summaries and games table
    expect(html).toContain("Win rate by guesser");
    expect(html).toContain("Solve rate by target");
    expect(html).toContain("67%");
    expect(html).toContain("0%");
    expect(html).toContain(`href="/debug/bench/season-3/full-1/${encodeURIComponent(sampleRows[0]!.id)}"`);
    expect(html).toContain("$0.0300");
    expect(html).toContain("12.3s");
    expect(html).toContain("forfeit");
    expect(html).toContain("error");
  });

  it("loads filtered bench games and preserves full facet dropdowns and Clear link", async () => {
    const requested: string[] = [];
    const filteredRows = sampleRows.filter((r) => r.guesser === "a/one" && r.guesser_effort === "high" && r.outcome === "won");
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      requested.push(url);
      if (url === "/api/debug/bench/runs") return Response.json({ runs: sampleRuns });
      if (url === "/api/debug/bench/games?season=season-3&run=full-1&guesser=a%2Fone%40high&outcome=won&tier=easy") {
        return Response.json({ season: "season-3", run: "full-1", games: filteredRows, summary: summarizeBenchGames(filteredRows) });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    };

    const query = { season: "season-3", run: "full-1", guesser: "a/one@high", outcome: "won", tier: "easy" };
    const runs = await loadBenchRuns(mockFetch);
    const games = await loadBenchGames("season-3", "full-1", { guesser: "a/one@high", outcome: "won", tier: "easy" }, mockFetch);
    expect(requested).toEqual([
      "/api/debug/bench/runs",
      "/api/debug/bench/games?season=season-3&run=full-1&guesser=a%2Fone%40high&outcome=won&tier=easy",
    ]);

    const facets = benchFacets(sampleRows, query);
    const html = renderToStaticMarkup(createElement(BenchListView, { runs, games, query, facets }));

    expect(html).toContain("1 of 5 games");
    expect(html).toContain('href="/debug/bench?season=season-3&amp;run=full-1"');
    expect(html).toContain(">Clear<");
    // Cached facets still offer other guessers/targets
    expect(html).toContain("b/two");
    expect(html).toContain("Tokyo (place, hard)");
    // Matching game link preserves filters; excluded games are not in the table
    expect(html).toContain(`href="/debug/bench/season-3/full-1/${encodeURIComponent(sampleRows[0]!.id)}?guesser=a%2Fone%40high&amp;outcome=won&amp;tier=easy"`);
    expect(html).not.toContain(encodeURIComponent(sampleRows[2]!.id));
  });

  it("renders plain empty/no-runs, no-matching-games, and 403 restricted states", async () => {
    const emptyRuns = await loadBenchRuns(async () => Response.json({ runs: [] }));
    const emptyHtml = renderToStaticMarkup(createElement(BenchListView, { runs: emptyRuns, games: { kind: "loading" }, query: {} }));
    expect(emptyHtml).toContain("No benchmark runs uploaded yet.");
    expect(emptyHtml).toContain('href="/debug"');

    const forbidden = await loadBenchRuns(async () => Response.json({ error: "forbidden" }, { status: 403 }));
    const gateHtml = renderToStaticMarkup(createElement(BenchListView, { runs: forbidden, games: { kind: "loading" }, query: {} }));
    expect(gateHtml).toContain("Access restricted.");
    expect(gateHtml).not.toContain("season-3");
    expect(gateHtml).not.toContain('href="/debug/bench"');

    const runs = await loadBenchRuns(async () => Response.json({ runs: sampleRuns }));
    const noMatch = await loadBenchGames("season-3", "full-1", { outcome: "error", target: "paris" }, async () =>
      Response.json({ season: "season-3", run: "full-1", games: [], summary: { guessers: [], targets: [] } }),
    );
    const noMatchHtml = renderToStaticMarkup(
      createElement(BenchListView, { runs, games: noMatch, query: { season: "season-3", run: "full-1", outcome: "error", target: "paris" } }),
    );
    expect(noMatchHtml).toContain("0 of 5 games");
    expect(noMatchHtml).toContain("No matching games.");
  });

  it("loads and renders a bench game page with Q&A, reasoning, line citations, Jev, usage/costs, and duration", async () => {
    const requested: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      requested.push(String(input));
      expect(init?.redirect).toBe("manual");
      return Response.json(sampleGame);
    };

    const loaded = await loadBenchGame("season-3", "full-1", sampleGame.id, mockFetch);
    expect(requested).toEqual([`/api/debug/bench/game?season=season-3&run=full-1&id=${encodeURIComponent(sampleGame.id)}`]);

    // Default collapsed state: previews show, fold bodies start collapsed
    const collapsed = renderToStaticMarkup(
      createElement(BenchGameView, { season: "season-3", run: "full-1", query: { outcome: "won" }, game: loaded }),
    );
    expect(collapsed).toContain('href="/debug/bench?season=season-3&amp;run=full-1&amp;outcome=won"');
    expect(collapsed).toContain("← season-3 / full-1");
    expect(collapsed).toContain("https://en.wikipedia.org/w/index.php?title=Paris&amp;oldid=7");
    expect(collapsed).toContain("a/one@high vs anthropic/claude-haiku-5.5");
    expect(collapsed).toContain("3 turns");
    expect(collapsed).toContain("$0.0300");
    expect(collapsed).toContain("12.3s");
    expect(collapsed).toContain("category shown");
    // Per-side usage table
    expect(collapsed).toContain(">guesser<");
    expect(collapsed).toContain(">answerer<");
    expect(collapsed).toContain(">judge<");
    expect(collapsed).toContain("1,200");
    expect(collapsed).toContain("$0.0180");
    expect(collapsed).toContain("$0.0020");
    // Turn-by-turn Q&A, guesser thoughts & answerer trace collapsed by default, Jev & alias verdicts, nudge
    expect(collapsed).toContain("Please call ask_question.");
    expect(collapsed).toContain("Guesser thoughts");
    expect(collapsed).toContain("Answerer trace");
    expect(collapsed).toContain("Is it in Europe?");
    expect(collapsed).toContain(">Yes<");
    expect(collapsed).toContain("1 cmd");
    expect(collapsed).toContain("1 rejected");
    expect(collapsed).toContain("1 unread");
    expect(collapsed).toContain("Capital of France [L2].");
    expect(collapsed).not.toContain("Cited L2");
    expect(collapsed).not.toContain("Paris is the capital of France.");
    expect(collapsed).not.toContain("Maybe, let me check.");
    expect(collapsed).toContain("Start with continents &lt;first&gt;.");
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).toContain(">Guess<");
    expect(collapsed).toContain(">Wrong<");
    expect(collapsed).toContain(">Correct<");
    expect(collapsed).toContain("Jev p=0.12");
    expect(collapsed).toContain("alias match");
    expect(collapsed).toContain("Expand all");
    expect(collapsed).toContain("Collapse all");

    // Chronological order in collapsed state: guesser thoughts -> question -> answerer trace
    expect(collapsed.indexOf("Guesser thoughts")).toBeLessThan(collapsed.indexOf("Is it in Europe?"));
    expect(collapsed.indexOf("Is it in Europe?")).toBeLessThan(collapsed.indexOf("Answerer trace"));
    // Guess turn chronological order: guesser thoughts -> guess -> verdict -> Jev
    expect(collapsed.indexOf("Try Lyon first.")).toBeLessThan(collapsed.indexOf("Lyon"));
    expect(collapsed.indexOf("Lyon")).toBeLessThan(collapsed.indexOf("Jev p=0.12"));

    // Questions and guesses share the exact same action typography class
    expect(collapsed).toContain('<span class="dbg-bench-action">Is it in Europe?</span>');
    expect(collapsed).toContain('<span class="dbg-bench-action">Lyon</span>');
    expect(collapsed).toContain('<span class="dbg-bench-action">Paris</span>');

    // Expanded state: guesser thoughts AND answerer trace open in strict chronological order
    const expanded = renderToStaticMarkup(
      createElement(BenchGameView, { season: "season-3", run: "full-1", game: loaded, defaultOpen: true }),
    );
    expect(expanded).toContain('aria-expanded="true"');
    expect(expanded).not.toContain('aria-expanded="false"');
    expect(expanded).toContain("$ grep -n France /article.md");
    expect(expanded).toContain("2:Paris is the capital of France.");
    expect(expanded).toContain("Maybe, let me check.");
    expect(expanded).toContain('Capital of France <span class="dbg-inline-cite">[L2]</span>.');
    expect(expanded).toContain('Cited L2, <span class="dbg-cite-unseen">L3 (not read)</span>');

    // Chronological order inside expanded question turn:
    // (1) guesser thoughts -> (2) question -> (3) tool calls -> rejected replies -> answerer explanation -> citations
    const iThoughts = expanded.indexOf("Start with continents &lt;first&gt;.");
    const iQuestion = expanded.indexOf("Is it in Europe?");
    const iCmd = expanded.indexOf("$ grep -n France /article.md");
    const iRejected = expanded.indexOf("Maybe, let me check.");
    const iReason = expanded.indexOf("Capital of France");
    const iCited = expanded.indexOf("Cited L2");
    expect(iThoughts).toBeGreaterThan(-1);
    expect(iThoughts).toBeLessThan(iQuestion);
    expect(iQuestion).toBeLessThan(iCmd);
    expect(iCmd).toBeLessThan(iRejected);
    expect(iRejected).toBeLessThan(iReason);
    expect(iReason).toBeLessThan(iCited);
  });

  it("omits empty disclosures on bare turns and deduplicates unseen citations", async () => {
    const bareGame: GameResult = {
      ...sampleGame,
      events: [
        {
          type: "question",
          turn: 1,
          question: "Is it in Asia?",
          answer: "yes",
          reason: "On Honshu [L3, L88].",
          rejectedReplies: [],
          commands: [],
          cited: [3, 88],
          citedUnseen: [88],
        },
        {
          type: "question",
          turn: 2,
          question: "Is it in Japan?",
          answer: "yes",
          reason: "",
          rejectedReplies: [],
          commands: [],
          cited: [],
          citedUnseen: [],
        },
      ],
    };
    const loaded = await loadBenchGame("season-3", "full-1", bareGame.id, async () => Response.json(bareGame));
    const expanded = renderToStaticMarkup(
      createElement(BenchGameView, { season: "season-3", run: "full-1", game: loaded, defaultOpen: true }),
    );
    expect(expanded).not.toContain("Guesser thoughts");
    expect(expanded).toContain('Cited L3, <span class="dbg-cite-unseen">L88 (not read)</span>');
    expect(expanded).not.toContain("L88,");
    // Only turn 1 has an Answerer trace fold; turn 2 renders no empty fold
    expect(expanded.match(/Answerer trace/g)).toHaveLength(1);
  });

  it("shows forfeitBy and error reasons on bench game pages", async () => {
    const errored: GameResult = {
      ...sampleGame,
      outcome: "forfeit",
      forfeitBy: "guesser",
      reason: "upstream 502",
      events: [],
      usage: { guesser: emptyUsage(), answerer: emptyUsage(), judge: emptyUsage() },
    };
    const loaded = await loadBenchGame("season-3", "full-1", errored.id, async () => Response.json(errored));
    const html = renderToStaticMarkup(createElement(BenchGameView, { season: "season-3", run: "full-1", game: loaded }));
    expect(html).toContain("forfeit");
    expect(html).toContain("by guesser");
    expect(html).toContain("upstream 502");
    expect(html).toContain("No events.");
  });
});

describe("Debug Site & Reports UI", () => {
  const siteRows: GameListing[] = [
    {
      id: "0b8a3c52-1f2e-4c8b-9a0d-2e5f6a7b8c9d",
      finished_at: "2026-12-10T18:45:00.000Z",
      title: "Eiffel Tower",
      category: "place",
      guesser: "human",
      answerer: "anthropic/claude-opus-5.5",
      outcome: "won",
      turns_used: 9,
      cost_usd: 0.0123,
      app_version: "v1",
    },
    {
      id: "1b8a3c52-1f2e-4c8b-9a0d-2e5f6a7b8c9e",
      finished_at: "2026-12-10T17:10:00.000Z",
      title: "Snow Leopard",
      category: "animal",
      guesser: "google/gemini-4-hydrogen",
      answerer: "anthropic/claude-opus-5.5",
      outcome: "lost",
      turns_used: 20,
      cost_usd: 0.0456,
      app_version: "v1",
    },
  ];

  const sitePayload = (overrides: Partial<SiteGamesResponse> = {}): SiteGamesResponse => ({
    games: siteRows,
    total: siteRows.length,
    totalAll: siteRows.length,
    facets: {
      guessers: ["google/gemini-4-hydrogen", "human"],
      categories: ["animal", "place"],
    },
    ...overrides,
  });

  const liveRow: LiveGameListing = {
    id: "2b8a3c52-1f2e-4c8b-9a0d-2e5f6a7b8c9f",
    startedAt: "2026-12-10T19:00:00.000Z",
    mode: "human",
    category: "place",
    guesser: "human",
    answerer: "anthropic/claude-opus-5.5",
    status: "human",
    title: "Machu Picchu",
    turns_used: 3,
    cost_usd: 0.004,
  };

  it("loads and renders the Site games table with Human filter, sort aria-sort, and hides empty In progress", async () => {
    const requested: string[] = [];
    const loaded = await loadSiteGames({}, {}, async (input, init) => {
      requested.push(String(input));
      expect(init?.redirect).toBe("manual");
      return Response.json(sitePayload());
    });
    expect(requested).toEqual(["/api/debug/games?sort=finished_at&dir=desc&limit=100&offset=0"]);

    const html = renderToStaticMarkup(
      createElement(SiteListView, {
        games: loaded,
        live: { kind: "ok", data: { games: [{ ...liveRow, status: "archived" }] } },
        query: {},
      }),
    );

    // 3-tab nav with Site active
    expect(html).toContain('<a href="/debug" class="on" aria-current="page">Site</a>');
    expect(html).toContain('href="/debug/reports"');
    expect(html).toContain('href="/debug/bench"');

    // In progress hidden when no active games; Things pill wall removed
    expect(html).not.toContain("In progress");
    expect(html).not.toContain("dbg-things");

    // Guesser dropdown has All, Human, AI (any), and distinct AI models (not duplicate human)
    expect(html).toContain('<option value="" selected="">All</option>');
    expect(html).toContain('<option value="human">Human</option>');
    expect(html).toContain('<option value="ai">AI (any)</option>');
    expect(html).toContain('<option value="google/gemini-4-hydrogen">google/gemini-4-hydrogen</option>');
    expect(html).not.toContain('<option value="human">human</option>');

    // Count line, columns, default Finished ↓ sort state, rows, no Clear or Load more
    expect(html).toContain("2 games");
    expect(html).not.toContain(">Clear<");
    expect(html).not.toContain("Load more");
    expect(html).toContain('aria-sort="descending"');
    expect(html).toContain('aria-sort="none"');
    expect(html).toContain("↓");
    expect(html).toContain("2026-12-10 18:45");
    expect(html).toContain(`href="/debug/${siteRows[0]!.id}"`);
    expect(html).toContain("Eiffel Tower");
    expect(html).toContain("$0.0123");
    expect(html).toContain("Snow Leopard");
    expect(html).toContain("$0.0456");
  });

  it("renders active filters, back-link query preservation, In progress strip, Load more, and empty/restricted states", () => {
    const filteredHtml = renderToStaticMarkup(
      createElement(SiteListView, {
        games: { kind: "ok", data: sitePayload({ games: [siteRows[0]!], total: 120, totalAll: 142 }) },
        live: { kind: "ok", data: { games: [liveRow] } },
        query: { guesser: "human", outcome: "won", sort: "turns_used", dir: "asc" },
      }),
    );
    expect(filteredHtml).toContain("In progress");
    expect(filteredHtml).toContain("Machu Picchu");
    expect(filteredHtml).toContain("120 of 142 games");
    expect(filteredHtml).toContain('href="/debug"');
    expect(filteredHtml).toContain(">Clear<");
    expect(filteredHtml).toContain('aria-sort="ascending"');
    expect(filteredHtml).toContain("↑");
    expect(filteredHtml).toContain(
      `href="/debug/${siteRows[0]!.id}?guesser=human&amp;outcome=won&amp;sort=turns_used&amp;dir=asc"`,
    );
    expect(filteredHtml).toContain(">Load more<");

    const loadingMoreHtml = renderToStaticMarkup(
      createElement(SiteListView, {
        games: { kind: "ok", data: sitePayload({ games: [siteRows[0]!], total: 5, totalAll: 5 }) },
        query: {},
        loadingMore: true,
      }),
    );
    expect(loadingMoreHtml).toContain("disabled");
    expect(loadingMoreHtml).toContain(">Loading…<");

    const emptyUnfiltered = renderToStaticMarkup(
      createElement(SiteListView, {
        games: { kind: "ok", data: sitePayload({ games: [], total: 0, totalAll: 0 }) },
        query: {},
      }),
    );
    expect(emptyUnfiltered).toContain("0 games");
    expect(emptyUnfiltered).toContain("No games yet.");

    const emptyFiltered = renderToStaticMarkup(
      createElement(SiteListView, {
        games: { kind: "ok", data: sitePayload({ games: [], total: 0, totalAll: 1 }) },
        query: { q: "mars" },
      }),
    );
    expect(emptyFiltered).toContain("0 of 1 game");
    expect(emptyFiltered).toContain("No matching games.");

    const restricted = renderToStaticMarkup(
      createElement(SiteListView, {
        games: { kind: "restricted" },
        live: { kind: "ok", data: { games: [liveRow] } },
        query: {},
      }),
    );
    expect(restricted).toContain("Access restricted.");
    expect(restricted).not.toContain("dbg-nav");
    expect(restricted).not.toContain("Machu Picchu");
    expect(restricted).not.toContain("Eiffel Tower");
  });

  it("renders ReportsView with nav, rows, empty state, and restricted gate", () => {
    const rows: FeedbackRow[] = [
      {
        id: "f1",
        created_at: "2026-12-10T18:00:00.000Z",
        game_id: siteRows[0]!.id,
        turn: 2,
        kind: "factual_error",
        text: "Answerer said no but it is in Paris.",
        snapshot_json: JSON.stringify({ title: "Eiffel Tower", turn: { turn: 2, question: "Is it in France?", answer: "no" } }),
        app_version: "v1",
      },
    ];
    const okHtml = renderToStaticMarkup(createElement(ReportsView, { reports: { kind: "ok", data: { feedback: rows } } }));
    expect(okHtml).toContain('<a href="/debug/reports" class="on" aria-current="page">Reports</a>');
    expect(okHtml).toContain(`href="/debug/${siteRows[0]!.id}"`);
    expect(okHtml).toContain("Eiffel Tower");
    expect(okHtml).toContain("Turn 2: Is it in France? → no");
    expect(okHtml).toContain("Answerer said no but it is in Paris.");

    const emptyHtml = renderToStaticMarkup(createElement(ReportsView, { reports: { kind: "ok", data: { feedback: [] } } }));
    expect(emptyHtml).toContain('aria-current="page"');
    expect(emptyHtml).toContain("None.");

    const restrictedHtml = renderToStaticMarkup(createElement(ReportsView, { reports: { kind: "restricted" } }));
    expect(restrictedHtml).toContain("Access restricted.");
    expect(restrictedHtml).not.toContain("dbg-nav");
    expect(restrictedHtml).not.toContain("Eiffel Tower");
  });
});
