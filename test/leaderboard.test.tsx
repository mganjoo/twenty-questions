import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { LeaderboardRow } from "../src/engine/scoring";
import { paretoFrontier, rowAvgTurns, rowKey } from "../web/src/lib/frontier";
import { type Board, Leaderboard } from "../web/src/screens/Leaderboard";

const season2: Board = JSON.parse(readFileSync("web/public/data/season-2/full-1/leaderboard.json", "utf8"));
const season4: Board = JSON.parse(readFileSync("web/public/data/season-4/full-1/leaderboard.json", "utf8"));

function makeRow(overrides: Partial<LeaderboardRow> & { guesser: string }): LeaderboardRow {
  const guesserCostPerGame = overrides.guesserCostPerGame ?? 0.05;
  return {
    games: 36,
    wins: 24,
    winRate: 24 / 36,
    winRateCi95: 0.15,
    avgTurns: 17.0,
    avgTurnsCi95: 1.5,
    avgTurnsOnWins: 15.0,
    score: 0.5,
    forfeits: 0,
    errors: 0,
    costPerGame: 0.06,
    guesserCostPerGame,
    guesserStandardCostPerGame: overrides.guesserStandardCostPerGame ?? guesserCostPerGame,
    tokensPerGame: 10000,
    secondsPerGame: 60,
    invalidPerGame: 0,
    wrongGuessesPerGame: 0.5,
    ...overrides,
  };
}

describe("Leaderboard helpers", () => {
  it("paretoFrontier maximizes winRate as cost increases and keeps distinct effort rows for the same model", () => {
    const rows = [
      makeRow({ guesser: "anthropic/claude-opus-5.5", effort: "low", winRate: 0.6, avgTurns: 17.8, guesserCostPerGame: 0.015 }),
      makeRow({ guesser: "anthropic/claude-opus-5.5", effort: "high", winRate: 0.8, avgTurns: 15.4, guesserCostPerGame: 0.07 }),
      makeRow({ guesser: "google/gemini-4-hydrogen", effort: "medium", winRate: 0.55, avgTurns: 18.0, guesserCostPerGame: 0.04 }),
    ];
    const { frontier, ids } = paretoFrontier(rows);
    expect(frontier.map(rowKey)).toEqual([
      "anthropic/claude-opus-5.5@low",
      "anthropic/claude-opus-5.5@high",
    ]);
    expect(ids.has("anthropic/claude-opus-5.5@low")).toBe(true);
    expect(ids.has("anthropic/claude-opus-5.5@high")).toBe(true);
    expect(ids.has("google/gemini-4-hydrogen@medium")).toBe(false);
  });

  it("rowAvgTurns uses avgTurns when present and falls back on legacy Season 2 data", () => {
    expect(rowAvgTurns({ avgTurns: 14.3, winRate: 0.9, avgTurnsOnWins: 12 })).toBe(14.3);

    const ranked = [...season2.rows].sort((a, b) => rowAvgTurns(a) - rowAvgTurns(b));
    expect(ranked.map((r) => [r.guesser, rowAvgTurns(r).toFixed(1)])).toEqual([
      ["google/gemini-4-neon", "15.9"],
      ["anthropic/claude-opus-5.5", "17.2"],
      ["google/gemini-4-hydrogen", "17.4"],
      ["google/gemini-3.8-flash", "17.6"],
      ["openai/gpt-5.6-sol", "18.1"],
      ["openai/gpt-5.6-luna", "18.9"],
      ["anthropic/claude-haiku-5.5", "19.3"],
    ]);
  });
});

describe("Leaderboard", () => {
  it("renders season 2 sorted by winRate with Win %, Turns, Cost, and win-rate frontier SVG", () => {
    const html = renderToStaticMarkup(createElement(Leaderboard, { initial: season2 }));

    // Column headers: Win primary alongside Turns and Cost
    expect(html).toContain(">Win %<");
    expect(html).toContain(">Turns<");
    expect(html).toContain(">Cost<");

    // All 7 models, avg turns, win %, and formatted guesser-only costs
    expect(html).toContain("Gemini 4 Neon");
    expect(html).toContain("15.9");
    expect(html).toContain("83%");
    expect(html).toContain("13.7¢");
    expect(html).toContain("Claude Opus 5.5");
    expect(html).toContain("17.2");
    expect(html).toContain("3.9¢");
    expect(html).toContain("Gemini 4 Hydrogen");
    expect(html).toContain("17.4");
    expect(html).toContain("5.3¢");
    expect(html).toContain("Gemini 3.8 Flash");
    expect(html).toContain("17.6");
    expect(html).toContain("2.7¢");
    expect(html).toContain("GPT-5.6 Sol");
    expect(html).toContain("18.1");
    expect(html).toContain("4.4¢");
    expect(html).toContain("GPT-5.6 Luna");
    expect(html).toContain("18.9");
    expect(html).toContain("0.17¢");
    expect(html).toContain("Claude Haiku 5.5");
    expect(html).toContain("19.3");
    expect(html).toContain("39%");
    expect(html).toContain("0.13¢");

    // Win rate primary, tie-broken by avgTurns ascending (Hydrogen 17.4 beats Sol 18.1 at 67%; Opus 17.2 beats Flash 17.6 at 56%)
    const rowOrder = [...html.matchAll(/<div class="row panel[^"]*" data-row-key="([^"]+)">/g)].map((m) => m[1]);
    expect(rowOrder).toEqual([
      "google/gemini-4-neon",
      "google/gemini-4-hydrogen",
      "openai/gpt-5.6-sol",
      "anthropic/claude-opus-5.5",
      "google/gemini-3.8-flash",
      "openai/gpt-5.6-luna",
      "anthropic/claude-haiku-5.5",
    ]);
    expect(html).not.toMatch(/<button [^>]*class="row panel/);
    expect(html).not.toContain("effort-tag");

    // Win-rate frontier SVG: 7 nodes (5 frontier, 2 dominated), Win rate axis, higher = better win rate
    expect(html).toContain("<svg");
    expect(html).toContain("Win rate");
    const svgNodes = html.match(/class="frontier-node /g) ?? [];
    expect(svgNodes).toHaveLength(7);
    expect(html.match(/data-frontier="true"/g) ?? []).toHaveLength(5);
    expect(html.match(/data-frontier="false"/g) ?? []).toHaveLength(2);
    expect(html).toContain('data-frontier-curve="true"');
    expect(html).toContain("Gemini 4 Neon: 83% win rate, 15.9 average turns, 13.7¢ per game, on cost frontier");

    // Higher win rate (Neon 83%) renders higher (smaller cy) than Haiku (39%)
    const cyOf = (key: string) => {
      const m = html.match(new RegExp(`data-row-key="${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[\\s\\S]*?<circle cx="[\\d.]+" cy="([\\d.]+)"`));
      return m ? Number(m[1]) : Number.NaN;
    };
    expect(cyOf("google/gemini-4-neon")).toBeLessThan(cyOf("anthropic/claude-haiku-5.5"));

    // No CI whisker at rest, no effort trajectory legend/paths on single-effort season 2, no NaN
    expect(html).not.toContain('data-ci-whisker="true"');
    expect(html).not.toContain("data-effort-trajectory=");
    expect(html).not.toContain("Effort path");
    expect(html).not.toContain("NaN");
    expect(html).not.toContain("15.3¢");
    expect(html).not.toContain("Pilot");
    expect(html).not.toMatch(/private/i);
  });

  it("renders distinct effort tags, distinct chart nodes, replay isolation, and active CI whisker for multi-effort models", () => {
    const multiEffort: Board = {
      season: "season-3",
      run: "full-1",
      rows: [
        makeRow({
          guesser: "google/gemini-4-neon",
          effort: "high",
          avgTurns: 15.9,
          avgTurnsCi95: 1.8,
          winRate: 30 / 36,
          winRateCi95: 0.13,
          guesserCostPerGame: 0.137,
        }),
        makeRow({
          guesser: "google/gemini-4-neon",
          effort: "low",
          avgTurns: 17.6,
          avgTurnsCi95: 1.4,
          winRate: 22 / 36,
          guesserCostPerGame: 0.032,
        }),
        makeRow({
          guesser: "anthropic/claude-opus-5.5",
          effort: "medium",
          avgTurns: 17.1,
          avgTurnsCi95: 1.5,
          winRate: 24 / 36,
          guesserCostPerGame: 0.055,
        }),
      ],
      replays: [
        {
          id: "g-high",
          guesser: "google/gemini-4-neon",
          guesserEffort: "high",
          target: { title: "Tiger" },
          outcome: "won",
          turnsUsed: 12,
        },
      ],
    };

    // At rest: distinct effort tags & chart nodes, no CI whisker yet, only high-effort Neon row is clickable
    const restingHtml = renderToStaticMarkup(createElement(Leaderboard, { initial: multiEffort }));
    expect(restingHtml).toContain('<span class="effort-tag">high</span>');
    expect(restingHtml).toContain('<span class="effort-tag">low</span>');
    expect(restingHtml).toContain('<span class="effort-tag">medium</span>');
    expect(restingHtml).toContain('data-row-key="google/gemini-4-neon@high"');
    expect(restingHtml).toContain('data-row-key="google/gemini-4-neon@low"');
    expect(restingHtml).toContain("<tspan>Neon</tspan>");
    expect(restingHtml).toContain(" · high</tspan>");
    expect(restingHtml).toContain(" · low</tspan>");
    expect(restingHtml.match(/<button [^>]*class="row panel[^"]*"/g) ?? []).toHaveLength(1);
    expect(restingHtml.match(/<div class="row panel[^"]*"/g) ?? []).toHaveLength(2);
    expect(restingHtml).not.toContain('data-ci-whisker="true"');

    // When active: renders 95% CI whisker, active effort trajectory, sibling pill, and win-rate+wins+CI+effort callout pill
    const activeHtml = renderToStaticMarkup(
      createElement(Leaderboard, { initial: multiEffort, initialActive: "google/gemini-4-neon@high" }),
    );
    expect(activeHtml).toContain('data-ci-whisker="true"');
    expect(activeHtml).toContain('data-effort-trajectory="google/gemini-4-neon" data-active="true"');
    expect(activeHtml).toContain('data-sibling-label="google/gemini-4-neon@low"');
    expect(activeHtml).toContain("Gemini 4 Neon (high) · 83% (24/36) ±13% · 15.9 turns · 13.7¢");
    expect(activeHtml).toContain('class="row panel pareto active" data-row-key="google/gemini-4-neon@high"');
    expect(activeHtml).toContain('class="row panel pareto sibling" data-row-key="google/gemini-4-neon@low"');
    expect(activeHtml).not.toContain('class="row panel active" data-row-key="google/gemini-4-neon@low"');
    expect(activeHtml).not.toContain("NaN");
  });

  it("renders Season 4 staircase frontier, win% · cost callouts, all headline labels, default effort trails, and interactive spotlight", () => {
    const restingHtml = renderToStaticMarkup(createElement(Leaderboard, { initial: season4 }));
    expect(restingHtml.match(/class="frontier-node /g) ?? []).toHaveLength(36);
    expect(restingHtml.match(/data-frontier="true"/g) ?? []).toHaveLength(7);
    expect(restingHtml.match(/data-frontier="false"/g) ?? []).toHaveLength(29);
    expect(restingHtml.match(/data-waypoint="true"/g) ?? []).toHaveLength(14);

    // Step-function staircase path (H/V segments, not cubic Bézier spline)
    const curveMatch = restingHtml.match(/data-frontier-curve="true" d="([^"]+)"/);
    expect(curveMatch).not.toBeNull();
    expect(curveMatch![1]).toContain(" H ");
    expect(curveMatch![1]).toContain(" V ");
    expect(curveMatch![1]).not.toContain(" C ");

    // Direct frontier win% · cost labels
    expect(restingHtml).toContain("89% · 25.7¢");
    expect(restingHtml).toContain("86% · 2.9¢");
    expect(restingHtml).toContain("69% · 0.12¢");
    expect(restingHtml).toContain("42% · 0.11¢");

    // All 17 headline short names labeled directly on the SVG without requiring hover
    for (const label of [
      "Neon",
      "Sol 6.2",
      "DeepSeek V4.1",
      "Haiku 5.5",
      "Astra 6.2",
      "Astra 6.3",
      "Hydrogen",
      "Fable 5.2",
      "Muse Wonder",
      "Opus 5.5",
      "Terra 6.1",
      "Qwen4 Max",
      "Sonnet 5.5",
      "Luna 6",
      "Muse Ember",
      "GLM-5.4",
      "Grok 4.7",
      "Inkling",
      "Inkling 2 Small",
      "Inkling 2 Mini",
    ]) {
      expect(restingHtml).toContain(label);
    }

    // Default effort trajectories with directional chevrons; no checkboxes or family legend
    expect(restingHtml).toContain("Effort path");
    expect(restingHtml).toContain('class="effort-chevron rest"');
    expect(restingHtml).not.toContain("<input");
    expect(restingHtml.match(/data-effort-trajectory="/g) ?? []).toHaveLength(7);
    expect(restingHtml).toContain('data-effort-trajectory="google/gemini-4-neon"');
    expect(restingHtml).toContain('data-effort-trajectory="openai/gpt-6.2-sol"');
    expect(restingHtml).toContain('data-effort-trajectory="anthropic/claude-opus-5.5"');
    expect(restingHtml).toContain('data-effort-trajectory="openai/gpt-6.3-astra"');
    expect(restingHtml).toContain('data-effort-trajectory="thinkingmachines/inkling"');
    expect(restingHtml).toContain('data-effort-trajectory="thinkingmachines/inkling-2-small"');
    expect(restingHtml).toContain('data-effort-trajectory="thinkingmachines/inkling-2-mini"');
    expect(restingHtml).toContain("GPT-6.3 Astra");
    expect(restingHtml).toContain("GPT-6.2 Astra");
    expect(restingHtml).not.toContain("NaN");

    const activeNeonHtml = renderToStaticMarkup(
      createElement(Leaderboard, { initial: season4, initialActive: "google/gemini-4-neon@high" }),
    );
    expect(activeNeonHtml).toContain('data-effort-trajectory="google/gemini-4-neon" data-active="true"');
    expect(activeNeonHtml).toContain('data-row-key="google/gemini-4-neon@medium" data-frontier="false" data-waypoint="true" data-sibling="true"');
    expect(activeNeonHtml).toContain('data-row-key="google/gemini-4-neon@low" data-frontier="false" data-waypoint="true" data-sibling="true"');
    expect(activeNeonHtml).toContain('data-sibling-label="google/gemini-4-neon@medium"');
    expect(activeNeonHtml).toContain('data-sibling-label="google/gemini-4-neon@low"');
    expect(activeNeonHtml).toContain('class="row panel pareto active" data-row-key="google/gemini-4-neon@high"');
    expect(activeNeonHtml).toContain('class="row panel sibling" data-row-key="google/gemini-4-neon@medium"');
    expect(activeNeonHtml).toContain('class="row panel sibling" data-row-key="google/gemini-4-neon@low"');
    expect(activeNeonHtml).toContain('data-ci-whisker="true"');

    const activeAstraHtml = renderToStaticMarkup(
      createElement(Leaderboard, { initial: season4, initialActive: "openai/gpt-6.3-astra@medium" }),
    );
    expect(activeAstraHtml).toContain('data-effort-trajectory="openai/gpt-6.3-astra" data-active="true"');
    expect(activeAstraHtml).toContain('data-sibling-label="openai/gpt-6.3-astra@low"');
    expect(activeAstraHtml).toContain('class="row panel sibling" data-row-key="openai/gpt-6.3-astra@low"');
    expect(activeAstraHtml).toContain('class="row panel" data-row-key="openai/gpt-6.2-astra@medium"');
  });

  it("keeps every visible resting label at identical coordinates regardless of which point is hovered", () => {
    const extractLabelPositions = (html: string) => {
      const positions = new Map<string, { x: string; y: string; anchor: string; leader: string | null }>();
      const groupRe = /<g class="frontier-label-group[^"]*">(?:<line ([^>]+)(?:\/>|><\/line>))?<text ([^>]+)>/g;
      for (const m of html.matchAll(groupRe)) {
        const lineAttrs = m[1] ?? null;
        const textAttrs = m[2]!;
        const key = textAttrs.match(/data-chart-label="([^"]+)"/)?.[1];
        const x = textAttrs.match(/\bx="([^"]+)"/)?.[1];
        const y = textAttrs.match(/\by="([^"]+)"/)?.[1];
        const anchor = textAttrs.match(/text-anchor="([^"]+)"/)?.[1];
        if (!key || !x || !y || !anchor) continue;
        const leader = lineAttrs
          ? ["x1", "y1", "x2", "y2"].map((a) => lineAttrs.match(new RegExp(`${a}="([^"]+)"`))?.[1] ?? "").join(",")
          : null;
        positions.set(key, { x, y, anchor, leader });
      }
      return positions;
    };

    const restingHtml = renderToStaticMarkup(createElement(Leaderboard, { initial: season4 }));
    const resting = extractLabelPositions(restingHtml);
    expect(resting.size).toBeGreaterThanOrEqual(22);

    for (const activeKey of [
      "openai/gpt-6.2-sol@high",
      "anthropic/claude-opus-5.5@medium",
      "google/gemini-4-neon@high",
      "openai/gpt-6.3-astra@medium",
    ]) {
      const hoveredHtml = renderToStaticMarkup(createElement(Leaderboard, { initial: season4, initialActive: activeKey }));
      const hovered = extractLabelPositions(hoveredHtml);
      expect(hovered.has(activeKey)).toBe(false);
      expect(hovered.size).toBeGreaterThan(10);
      for (const [key, pos] of hovered) {
        expect(pos, `${key} moved when hovering ${activeKey}`).toEqual(resting.get(key));
      }
    }

    // Hovering Opus 5.5 hides occluded Sol 6.2 frontier label behind the callout pill instead of moving it
    const opusHover = extractLabelPositions(
      renderToStaticMarkup(createElement(Leaderboard, { initial: season4, initialActive: "anthropic/claude-opus-5.5@medium" })),
    );
    expect(opusHover.has("openai/gpt-6.2-sol@high")).toBe(false);
    expect(opusHover.get("deepseek/deepseek-v4.1-flash-1017@high")).toEqual(
      resting.get("deepseek/deepseek-v4.1-flash-1017@high"),
    );
  });

  it("lists every Season 4 config with Pareto badges, win counts, and sortable numeric headers", () => {
    const html = renderToStaticMarkup(createElement(Leaderboard, { initial: season4 }));
    const rowKeys = [...html.matchAll(/<div class="row panel[^"]*" data-row-key="([^"]+)">/g)].map((m) => m[1]);
    expect(rowKeys).toHaveLength(36);
    expect(rowKeys.slice(0, 3)).toEqual(["google/gemini-4-neon@high", "google/gemini-4-neon@medium", "openai/gpt-6.2-sol@high"]);
    expect(rowKeys.at(-1)).toBe("thinkingmachines/inkling@low");

    // Pareto rows match the chart's frontier set
    const paretoRows = [...html.matchAll(/class="row panel pareto" data-row-key="([^"]+)"/g)].map((m) => m[1]);
    expect(paretoRows.sort()).toEqual([...paretoFrontier(season4.rows).ids].sort());
    expect(html.match(/class="pareto-badge">Pareto</g) ?? []).toHaveLength(7);

    expect(html).toContain('89%<span class="win-count"> (32/36)</span>');
    expect(html).toContain('42%<span class="win-count"> (15/36)</span>');

    expect(html).toContain('role="columnheader" aria-sort="descending"><button type="button" class="sort-head on"><span class="sort-arrow" aria-hidden="true">↓</span>Win %');
    expect(html.match(/aria-sort="none"/g) ?? []).toHaveLength(2);
    expect(html).toContain(">Turns<");
    expect(html).toContain(">Cost<");
  });

  it("shows the win percent alone when a row has no win counts", () => {
    const legacy: Board = {
      ...season2,
      rows: season2.rows.map(({ wins: _w, games: _g, ...r }) => r as LeaderboardRow),
    };
    const html = renderToStaticMarkup(createElement(Leaderboard, { initial: legacy }));
    expect(html).toContain("83%");
    expect(html).not.toContain("win-count");
    expect(html).not.toContain("undefined");
  });

  it("renders a clickable button row only for models that have replays, and shows Pilot for pilot runs", () => {
    const withReplays: Board = {
      ...season2,
      run: "pilot",
      rows: season2.rows.slice(0, 2),
      replays: [{ id: "g1", guesser: season2.rows[0]!.guesser, target: { title: "Tiger" }, outcome: "won", turnsUsed: 12 }],
    };
    const html = renderToStaticMarkup(createElement(Leaderboard, { initial: withReplays }));

    expect(html).toContain("Pilot");
    expect(html.match(/<button [^>]*class="row panel[^"]*"/g) ?? []).toHaveLength(1);
    expect(html.match(/<div class="row panel[^"]*"/g) ?? []).toHaveLength(1);
  });

  it("handles loading, empty, and <2 positive-cost row states gracefully without NaN", () => {
    const loadingHtml = renderToStaticMarkup(createElement(Leaderboard, { initial: undefined }));
    expect(loadingHtml).toContain("Leaderboard");
    expect(loadingHtml).not.toContain("<svg");
    expect(loadingHtml).not.toContain("No results yet.");

    const nullHtml = renderToStaticMarkup(createElement(Leaderboard, { initial: null }));
    expect(nullHtml).toContain("No results yet.");
    expect(nullHtml).not.toContain("<svg");

    const emptyRowsHtml = renderToStaticMarkup(createElement(Leaderboard, { initial: { ...season2, rows: [] } }));
    expect(emptyRowsHtml).toContain("No results yet.");
    expect(emptyRowsHtml).not.toContain("<svg");

    const onePositiveHtml = renderToStaticMarkup(
      createElement(Leaderboard, {
        initial: {
          ...season2,
          rows: [season2.rows[0]!, { ...season2.rows[1]!, guesserCostPerGame: 0, costPerGame: 0 }],
        },
      }),
    );
    expect(onePositiveHtml).toContain("Gemini 4 Neon");
    expect(onePositiveHtml).toContain("Gemini 4 Hydrogen");
    expect(onePositiveHtml).not.toContain('data-frontier-curve="true"');
    expect(onePositiveHtml).not.toContain("NaN");

    const zeroPositiveHtml = renderToStaticMarkup(
      createElement(Leaderboard, {
        initial: {
          ...season2,
          rows: [{ ...season2.rows[0]!, guesserCostPerGame: 0, costPerGame: 0 }],
        },
      }),
    );
    expect(zeroPositiveHtml).toContain("Gemini 4 Neon");
    expect(zeroPositiveHtml).not.toContain("<svg");
    expect(zeroPositiveHtml).not.toContain("NaN");
  });
});
