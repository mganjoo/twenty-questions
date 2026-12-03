import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type Board, Leaderboard } from "../web/src/screens/Leaderboard";

const season2: Board = JSON.parse(readFileSync("web/public/data/season-2/full-1/leaderboard.json", "utf8"));

describe("Leaderboard", () => {
  it("renders season 2 with all 7 models, win %, guesser cost, frontier SVG, and non-clickable rows when there are no replays", () => {
    const html = renderToStaticMarkup(createElement(Leaderboard, { initial: season2 }));

    // All 7 models, win %, and formatted guesser-only costs
    expect(html).toContain("Gemini 4 Neon");
    expect(html).toContain("83%");
    expect(html).toContain("13.7¢");
    expect(html).toContain("Gemini 4 Hydrogen");
    expect(html).toContain("5.3¢");
    expect(html).toContain("GPT-5.6 Sol");
    expect(html).toContain("4.4¢");
    expect(html).toContain("Claude Opus 5.5");
    expect(html).toContain("3.9¢");
    expect(html).toContain("Gemini 3.8 Flash");
    expect(html).toContain("2.7¢");
    expect(html).toContain("GPT-5.6 Luna");
    expect(html).toContain("0.17¢");
    expect(html).toContain("Claude Haiku 5.5");
    expect(html).toContain("39%");
    expect(html).toContain("0.13¢");

    // 7 data rows rendered as divs, not buttons
    const panelRows = html.match(/<div class="row panel"[^>]*>/g) ?? [];
    expect(panelRows).toHaveLength(7);
    expect(html).not.toContain("<button");

    // Frontier SVG has 7 model nodes (5 frontier, 2 dominated) and a smooth frontier curve path
    expect(html).toContain("<svg");
    const svgNodes = html.match(/class="frontier-node /g) ?? [];
    expect(svgNodes).toHaveLength(7);
    expect(html.match(/data-frontier="true"/g) ?? []).toHaveLength(5);
    expect(html.match(/data-frontier="false"/g) ?? []).toHaveLength(2);
    expect(html).toContain('data-frontier-curve="true"');
    expect(html).toContain("Gemini 4 Neon: 83% win rate, 13.7¢ per game, on cost frontier");
    expect(html).not.toContain("NaN");

    // No turns, answerer-inclusive total cost, pilot tag, or private target copy
    expect(html).not.toContain("Turns");
    expect(html).not.toContain("15.3¢");
    expect(html).not.toContain("Pilot");
    expect(html).not.toMatch(/private/i);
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
    expect(html.match(/<button [^>]*class="row panel"/g) ?? []).toHaveLength(1);
    expect(html.match(/<div class="row panel"/g) ?? []).toHaveLength(1);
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
