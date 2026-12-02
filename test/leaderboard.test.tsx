import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type Board, Leaderboard } from "../web/src/screens/Leaderboard";

const season2: Board = JSON.parse(readFileSync("web/public/data/season-2/full-1/leaderboard.json", "utf8"));

describe("Leaderboard", () => {
  it("renders season 2 with only model and win %, and non-clickable rows when there are no replays", () => {
    const html = renderToStaticMarkup(createElement(Leaderboard, { initial: season2 }));

    expect(html).toContain("Gemini 4 Neon");
    expect(html).toContain("83%");
    expect(html).toContain("Claude Haiku 5.5");
    expect(html).toContain("39%");

    // 7 data rows rendered as divs, not buttons
    const panelRows = html.match(/<div class="row panel">/g) ?? [];
    expect(panelRows).toHaveLength(7);
    expect(html).not.toContain("<button");

    // No turns, cost, pilot tag, or target/season copy
    expect(html).not.toContain("Turns");
    expect(html).not.toContain("$/game");
    expect(html).not.toContain("14.9");
    expect(html).not.toContain("15¢");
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
    expect(html.match(/<div class="row panel">/g) ?? []).toHaveLength(1);
  });
});
