import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { LeaderboardRow } from "../src/engine/scoring";
import {
  formatAxisCost,
  formatCost,
  logTicks,
  monotoneAreaPath,
  monotoneCurvePath,
  paretoFrontier,
  rowCost,
  shortModelName,
} from "../web/src/lib/frontier";

const season2: { rows: LeaderboardRow[] } = JSON.parse(
  readFileSync("web/public/data/season-2/full-1/leaderboard.json", "utf8"),
);

function row(guesser: string, winRate: number, guesserCostPerGame: number, costPerGame = guesserCostPerGame + 0.01): LeaderboardRow {
  return {
    guesser,
    games: 36,
    wins: Math.round(winRate * 36),
    winRate,
    avgTurns: winRate * 15 + (1 - winRate) * 21,
    avgTurnsCi95: null,
    avgTurnsOnWins: 15,
    score: winRate * 0.8,
    forfeits: 0,
    errors: 0,
    costPerGame,
    guesserCostPerGame,
    tokensPerGame: 10000,
    secondsPerGame: 60,
    invalidPerGame: 0,
    wrongGuessesPerGame: 0.5,
  };
}

describe("rowCost", () => {
  it("prefers guesserCostPerGame and falls back to costPerGame", () => {
    expect(rowCost({ costPerGame: 0.15, guesserCostPerGame: 0.13 })).toBe(0.13);
    expect(rowCost({ costPerGame: 0.15, guesserCostPerGame: undefined })).toBe(0.15);
    expect(rowCost({ costPerGame: 0.15, guesserCostPerGame: 0 })).toBe(0);
  });
});

describe("formatCost", () => {
  it("formats sub-cent, cent, and dollar amounts adaptively", () => {
    expect(formatCost(0.001282429)).toBe("0.13¢");
    expect(formatCost(0.001706257)).toBe("0.17¢");
    expect(formatCost(0.027024564)).toBe("2.7¢");
    expect(formatCost(0.137249523)).toBe("13.7¢");
    expect(formatCost(1.25)).toBe("$1.25");
    expect(formatCost(1)).toBe("$1.00");
    expect(formatCost(0.01)).toBe("1.0¢");
    expect(formatCost(0)).toBe("0.00¢");
    expect(formatCost(Number.NaN)).toBe("—");
  });
});

describe("formatAxisCost & logTicks", () => {
  it("produces clean power-of-10 ticks and labels", () => {
    expect(logTicks(-3.15, -0.55)).toEqual([0.001, 0.01, 0.1]);
    expect(logTicks(-3.15, -0.55).map(formatAxisCost)).toEqual(["0.1¢", "1¢", "10¢"]);
    expect(formatAxisCost(1)).toBe("$1");
    expect(formatAxisCost(10)).toBe("$10");
  });

  it("adds 2x/5x sub-decade ticks when span is narrow", () => {
    const ticks = logTicks(-1.8, -1.1);
    expect(ticks.length).toBeGreaterThanOrEqual(2);
  });
});

describe("paretoFrontier", () => {
  it("extracts the exact season 2 frontier in ascending cost order, excluding Opus and Hydrogen", () => {
    const { frontier, ids } = paretoFrontier(season2.rows);
    expect(frontier.map((r) => r.guesser)).toEqual([
      "anthropic/claude-haiku-5.5",
      "openai/gpt-5.6-luna",
      "google/gemini-3.8-flash",
      "openai/gpt-5.6-sol",
      "google/gemini-4-neon",
    ]);
    expect(ids.has("anthropic/claude-opus-5.5")).toBe(false);
    expect(ids.has("google/gemini-4-hydrogen")).toBe(false);
    expect(ids.size).toBe(5);
  });

  it("handles equal winRate ties by keeping only the cheaper model", () => {
    const { frontier } = paretoFrontier([
      row("expensive", 0.7, 0.08),
      row("cheap", 0.7, 0.03),
    ]);
    expect(frontier.map((r) => r.guesser)).toEqual(["cheap"]);
  });

  it("handles equal cost ties by keeping the higher winRate model", () => {
    const { frontier } = paretoFrontier([
      row("worse", 0.5, 0.02),
      row("better", 0.7, 0.02),
    ]);
    expect(frontier.map((r) => r.guesser)).toEqual(["better"]);
  });

  it("handles 0 rows, 1 row, and zero/non-positive costs", () => {
    expect(paretoFrontier([]).frontier).toEqual([]);
    expect(paretoFrontier([row("solo", 0.5, 0.02)]).frontier.map((r) => r.guesser)).toEqual(["solo"]);
    expect(paretoFrontier([row("free", 0.9, 0), row("neg", 0.8, -0.01), row("paid", 0.4, 0.01)]).frontier.map((r) => r.guesser)).toEqual([
      "paid",
    ]);
  });
});

describe("monotoneCurvePath", () => {
  it("returns empty string for < 2 points and a straight segment for 2 points", () => {
    expect(monotoneCurvePath([])).toBe("");
    expect(monotoneCurvePath([{ x: 10, y: 80 }])).toBe("");
    expect(monotoneCurvePath([{ x: 10, y: 80 }, { x: 100, y: 20 }])).toBe("M 10 80 L 100 20");
    expect(monotoneAreaPath([{ x: 10, y: 80 }], 200)).toBe("");
  });

  it("produces a smooth monotone cubic Bézier path with no overshoot on season 2 points", () => {
    const pts = [
      { x: 100, y: 180 },
      { x: 140, y: 162 },
      { x: 520, y: 126 },
      { x: 590, y: 90 },
      { x: 750, y: 36 },
    ];
    const d = monotoneCurvePath(pts);
    expect(d.startsWith("M 100 180 C ")).toBe(true);
    expect(d).not.toContain("NaN");

    // Sample every cubic segment and verify y decreases monotonically without dipping below y0 or overshooting y1.
    const segs = [...d.matchAll(/C ([\d.-]+) ([\d.-]+) ([\d.-]+) ([\d.-]+) ([\d.-]+) ([\d.-]+)/g)];
    expect(segs).toHaveLength(pts.length - 1);
    for (let i = 0; i < segs.length; i++) {
      const p0 = pts[i]!;
      const [, cx1s, cy1s, cx2s, cy2s, x1s, y1s] = segs[i]!;
      const cy1 = Number(cy1s);
      const cy2 = Number(cy2s);
      const y1 = Number(y1s);
      let prevY = p0.y;
      for (let step = 1; step <= 20; step++) {
        const t = step / 20;
        const mt = 1 - t;
        const y = mt ** 3 * p0.y + 3 * mt ** 2 * t * cy1 + 3 * mt * t ** 2 * cy2 + t ** 3 * y1;
        expect(y).toBeLessThanOrEqual(prevY + 1e-6);
        prevY = y;
      }
      expect(Number(cx1s)).toBeGreaterThan(p0.x);
      expect(Number(cx2s)).toBeLessThan(Number(x1s));
    }

    const area = monotoneAreaPath(pts, 220);
    expect(area.endsWith("L 750 220 L 100 220 Z")).toBe(true);
  });
});

describe("shortModelName", () => {
  it("strips leading vendor/generation prefixes for compact mobile labels", () => {
    expect(shortModelName("Gemini 4 Neon")).toBe("Neon");
    expect(shortModelName("Gemini 3.8 Flash")).toBe("Flash");
    expect(shortModelName("GPT-5.6 Sol")).toBe("Sol");
    expect(shortModelName("Claude Haiku 5.5")).toBe("Haiku 5.5");
  });
});
