import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ReasoningEffort } from "../src/engine/chat";
import type { LeaderboardRow } from "../src/engine/scoring";
import {
  effortSeries,
  formatAxisCost,
  formatCost,
  formatTurns,
  logTicks,
  monotoneAreaPath,
  monotoneCurvePath,
  paretoFrontier,
  placeLabels,
  rowAvgTurns,
  rowCost,
  rowKey,
  sampleMonotoneCurve,
  shortModelName,
  trajectoryPath,
  turnsAxis,
} from "../web/src/lib/frontier";

const season2: { rows: LeaderboardRow[] } = JSON.parse(
  readFileSync("web/public/data/season-2/full-1/leaderboard.json", "utf8"),
);
const season4: { rows: LeaderboardRow[] } = JSON.parse(
  readFileSync("web/public/data/season-4/full-1/leaderboard.json", "utf8"),
);

function row(
  guesser: string,
  avgTurns: number,
  guesserCostPerGame: number,
  opts: { effort?: ReasoningEffort; winRate?: number; costPerGame?: number; guesserStandardCostPerGame?: number } = {},
): LeaderboardRow {
  const winRate = opts.winRate ?? Math.max(0, Math.min(1, (21 - avgTurns) / 7));
  const costPerGame = opts.costPerGame ?? guesserCostPerGame + 0.01;
  return {
    guesser,
    ...(opts.effort ? { effort: opts.effort } : {}),
    games: 36,
    wins: Math.round(winRate * 36),
    winRate,
    winRateCi95: null,
    avgTurns,
    avgTurnsCi95: null,
    avgTurnsOnWins: 15,
    score: winRate * 0.8,
    forfeits: 0,
    errors: 0,
    costPerGame,
    guesserCostPerGame,
    guesserStandardCostPerGame: opts.guesserStandardCostPerGame ?? guesserCostPerGame,
    tokensPerGame: 10000,
    secondsPerGame: 60,
    invalidPerGame: 0,
    wrongGuessesPerGame: 0.5,
  };
}

describe("rowKey", () => {
  it("returns guesser alone without effort and guesser@effort when effort is set", () => {
    expect(rowKey({ guesser: "anthropic/claude-opus-5.5" })).toBe("anthropic/claude-opus-5.5");
    expect(rowKey({ guesser: "anthropic/claude-opus-5.5", effort: "high" })).toBe("anthropic/claude-opus-5.5@high");
    expect(rowKey({ guesser: "anthropic/claude-opus-5.5", effort: "low" })).toBe("anthropic/claude-opus-5.5@low");
  });
});

describe("rowAvgTurns & formatTurns", () => {
  it("prefers finite avgTurns and falls back to penalized turns for legacy snapshots", () => {
    expect(rowAvgTurns({ avgTurns: 15.4, winRate: 0.5, avgTurnsOnWins: 14 })).toBe(15.4);
    expect(rowAvgTurns({ winRate: 0.5, avgTurnsOnWins: 15 })).toBe(18);
    expect(rowAvgTurns({ winRate: 0, avgTurnsOnWins: null })).toBe(21);
    expect(rowAvgTurns({ avgTurns: Number.NaN, winRate: 0.5, avgTurnsOnWins: 13 })).toBe(17);
  });

  it("computes season 2 legacy penalized turns accurately", () => {
    const byModel = new Map(season2.rows.map((r) => [r.guesser, formatTurns(rowAvgTurns(r))]));
    expect(byModel.get("google/gemini-4-neon")).toBe("15.9");
    expect(byModel.get("anthropic/claude-opus-5.5")).toBe("17.2");
    expect(byModel.get("google/gemini-4-hydrogen")).toBe("17.4");
    expect(byModel.get("google/gemini-3.8-flash")).toBe("17.6");
    expect(byModel.get("openai/gpt-5.6-sol")).toBe("18.1");
    expect(byModel.get("openai/gpt-5.6-luna")).toBe("18.9");
    expect(byModel.get("anthropic/claude-haiku-5.5")).toBe("19.3");
  });

  it("formats turns to 1 decimal place and handles non-finite values", () => {
    expect(formatTurns(15.888)).toBe("15.9");
    expect(formatTurns(21)).toBe("21.0");
    expect(formatTurns(Number.NaN)).toBe("—");
  });
});

describe("rowCost", () => {
  it("prefers guesserStandardCostPerGame, falling back to guesserCostPerGame then costPerGame", () => {
    expect(rowCost({ costPerGame: 0.15, guesserCostPerGame: 0.13, guesserStandardCostPerGame: 0.2 })).toBe(0.2);
    expect(rowCost({ costPerGame: 0.15, guesserCostPerGame: 0.13, guesserStandardCostPerGame: 0 })).toBe(0);
    expect(rowCost({ costPerGame: 0.15, guesserCostPerGame: 0.13, guesserStandardCostPerGame: undefined })).toBe(0.13);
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

describe("turnsAxis", () => {
  it("anchors bottom at 21 and adapts top and ticks cleanly across turn ranges", () => {
    expect(turnsAxis(15.89)).toEqual({ yTop: 14, yBottom: 21, yTicks: [14, 16, 18, 20] });
    expect(turnsAxis(14.0)).toEqual({ yTop: 12, yBottom: 21, yTicks: [12, 14, 16, 18, 20] });
    expect(turnsAxis(12.2)).toEqual({ yTop: 9, yBottom: 21, yTicks: [9, 12, 15, 18, 21] });
    expect(turnsAxis(19.5)).toEqual({ yTop: 18, yBottom: 21, yTicks: [18, 19, 20, 21] });
  });
});

describe("paretoFrontier", () => {
  it("extracts the season 2 win-rate frontier in ascending cost order, excluding Opus and Hydrogen", () => {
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

  it("distinguishes two effort levels of the same model via rowKey", () => {
    const rows = [
      row("anthropic/claude-opus-5.5", 17.8, 0.02, { effort: "low" }),
      row("anthropic/claude-opus-5.5", 15.5, 0.08, { effort: "high" }),
      row("google/gemini-4-hydrogen", 17.9, 0.05, { effort: "medium" }),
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

  it("uses guesserStandardCostPerGame so flex-discounted models do not skew the frontier", () => {
    // "flex-model" looks cheaper by billed guesserCostPerGame (0.04 vs 0.06),
    // but at standard list pricing (0.08 vs 0.06) it is strictly dominated by "std-model".
    const { frontier, ids } = paretoFrontier([
      row("flex-model", 17.0, 0.04, { guesserStandardCostPerGame: 0.08 }),
      row("std-model", 16.5, 0.06, { guesserStandardCostPerGame: 0.06 }),
    ]);
    expect(frontier.map((r) => r.guesser)).toEqual(["std-model"]);
    expect(ids.has("flex-model")).toBe(false);
  });

  it("handles equal avgTurns ties by keeping only the cheaper model", () => {
    const { frontier } = paretoFrontier([
      row("expensive", 16.5, 0.08),
      row("cheap", 16.5, 0.03),
    ]);
    expect(frontier.map((r) => r.guesser)).toEqual(["cheap"]);
  });

  it("handles equal cost ties by keeping the lower avgTurns model", () => {
    const { frontier } = paretoFrontier([
      row("worse", 18.0, 0.02),
      row("better", 16.0, 0.02),
    ]);
    expect(frontier.map((r) => r.guesser)).toEqual(["better"]);
  });

  it("handles 0 rows, 1 row, and zero/non-positive costs", () => {
    expect(paretoFrontier([]).frontier).toEqual([]);
    expect(paretoFrontier([row("solo", 17.0, 0.02)]).frontier.map((r) => r.guesser)).toEqual(["solo"]);
    expect(paretoFrontier([row("free", 14.0, 0), row("neg", 15.0, -0.01), row("paid", 18.5, 0.01)]).frontier.map((r) => r.guesser)).toEqual([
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
  it("strips leading vendor prefixes while keeping GPT and colliding sibling versions distinct", () => {
    expect(shortModelName("Gemini 4 Neon")).toBe("Neon");
    expect(shortModelName("Gemini 3.8 Flash")).toBe("Flash");
    expect(shortModelName("GPT-5.6 Sol")).toBe("Sol 5.6");
    expect(shortModelName("GPT-6.2 Astra")).toBe("Astra 6.2");
    expect(shortModelName("GPT-6.3 Astra")).toBe("Astra 6.3");
    expect(shortModelName("Claude Haiku 5.5")).toBe("Haiku 5.5");

    const collidingGemini = ["Gemini 3.8 Flash", "Gemini 4 Flash", "Gemini 4 Neon"];
    expect(shortModelName("Gemini 3.8 Flash", collidingGemini)).toBe("Flash 3.8");
    expect(shortModelName("Gemini 4 Flash", collidingGemini)).toBe("Flash 4");
    expect(shortModelName("Gemini 4 Neon", collidingGemini)).toBe("Neon");
  });
});

describe("effortSeries & trajectoryPath", () => {
  it("groups multi-effort models in reasoning effort order even when higher effort is cheaper", () => {
    const series = effortSeries(season4.rows);
    const byGuesser = new Map(series.map((s) => [s.guesser, s.rows.map((r) => r.effort)]));
    expect(byGuesser.size).toBe(4);
    expect(byGuesser.get("google/gemini-4-neon")).toEqual(["low", "medium", "high"]);
    expect(byGuesser.get("openai/gpt-6.2-sol")).toEqual(["low", "medium", "high"]);
    expect(byGuesser.get("anthropic/claude-opus-5.5")).toEqual(["low", "medium", "high"]);
    expect(byGuesser.get("openai/gpt-6.3-astra")).toEqual(["low", "medium"]);
    expect(effortSeries(season2.rows)).toEqual([]);
  });

  it("uses straight segments when unobstructed and bows smoothly around an intervening foreign dot", () => {
    expect(trajectoryPath([]).path).toBe("");
    expect(trajectoryPath([{ x: 10, y: 20 }]).path).toBe("");

    const clear = trajectoryPath(
      [
        { x: 100, y: 120 },
        { x: 150, y: 80 },
      ],
      [{ x: 300, y: 40 }],
    );
    expect(clear.path).toBe("M 100 120 L 150 80");
    expect(clear.segments).toHaveLength(1);

    const obstructed = trajectoryPath(
      [
        { x: 200, y: 100 },
        { x: 200, y: 50 },
      ],
      [{ x: 200, y: 75 }],
    );
    expect(obstructed.path).toContain(" Q ");
    expect(obstructed.segments[0]!.mid.x).not.toBe(200);
    expect(obstructed.avoidSegments.length).toBeGreaterThan(1);
  });

  it("places labels away from avoided curve segments and callout boxes", () => {
    const frontierPts = [
      { x: 60, y: 120 },
      { x: 62, y: 80 },
      { x: 240, y: 50 },
    ];
    const segs = sampleMonotoneCurve(frontierPts, 6);
    const placed = placeLabels(
      [{ id: "pt", label: "DeepSeek V4.1", x: 62, y: 80, frontier: true }],
      { left: 40, top: 14, right: 340, bottom: 190 },
      10.5,
      frontierPts,
      {
        avoidSegments: segs,
        avoidBoxes: [{ left: 50, top: 55, right: 160, bottom: 78 }],
      },
    );
    const label = placed.get("pt");
    expect(label).toBeDefined();
    expect(label!.y).toBeGreaterThan(80);
  });
});
