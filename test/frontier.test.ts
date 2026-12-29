import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ReasoningEffort } from "../src/engine/chat";
import type { LeaderboardRow } from "../src/engine/scoring";
import {
  compareRows,
  DEFAULT_SORT,
  effortSeries,
  formatAxisCost,
  formatCost,
  formatTurns,
  headlineRowKeys,
  type LabelInput,
  logTicks,
  nextSort,
  paretoFrontier,
  placeLabels,
  rectsOverlap,
  rowAvgTurns,
  rowCost,
  rowKey,
  segmentsIntersect,
  shortEffort,
  shortModelName,
  stepFrontierAreaPath,
  stepFrontierPath,
  stepFrontierSegments,
  trajectoryPath,
  winCounts,
  turnsAxis,
  winRateAxis,
} from "../web/src/lib/frontier";
import { modelName } from "../web/src/lib/clients";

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

describe("stepFrontierPath, stepFrontierAreaPath & stepFrontierSegments", () => {
  it("returns empty string for <2 points unless extending horizontally over pricier dominated points", () => {
    expect(stepFrontierPath([])).toBe("");
    expect(stepFrontierPath([{ x: 10, y: 80 }])).toBe("");
    expect(stepFrontierPath([{ x: 10, y: 80 }], 10)).toBe("");
    expect(stepFrontierPath([{ x: 10, y: 80 }], 120)).toBe("M 10 80 H 120");
    expect(stepFrontierAreaPath([{ x: 10, y: 80 }], 200)).toBe("");
    expect(stepFrontierAreaPath([{ x: 10, y: 80 }], 200, 120)).toBe("M 10 80 H 120 L 120 200 L 10 200 Z");
    expect(stepFrontierSegments([{ x: 10, y: 80 }])).toEqual([]);
  });

  it("builds a clean horizontal-then-vertical Pareto staircase and shaded area on multi-point frontiers", () => {
    const pts = [
      { x: 100, y: 180 },
      { x: 140, y: 120 },
      { x: 520, y: 70 },
      { x: 750, y: 36 },
    ];
    expect(stepFrontierPath(pts)).toBe("M 100 180 H 140 V 120 H 520 V 70 H 750 V 36");
    expect(stepFrontierPath(pts, 750)).toBe("M 100 180 H 140 V 120 H 520 V 70 H 750 V 36");
    expect(stepFrontierPath(pts, 820)).toBe("M 100 180 H 140 V 120 H 520 V 70 H 750 V 36 H 820");

    const area = stepFrontierAreaPath(pts, 220);
    expect(area).toBe("M 100 180 H 140 V 120 H 520 V 70 H 750 V 36 L 750 220 L 100 220 Z");
    expect(stepFrontierAreaPath(pts, 220, 820)).toBe(
      "M 100 180 H 140 V 120 H 520 V 70 H 750 V 36 H 820 L 820 220 L 100 220 Z",
    );

    const segs = stepFrontierSegments(pts, 820);
    expect(segs).toEqual([
      [{ x: 100, y: 180 }, { x: 140, y: 180 }],
      [{ x: 140, y: 180 }, { x: 140, y: 120 }],
      [{ x: 140, y: 120 }, { x: 520, y: 120 }],
      [{ x: 520, y: 120 }, { x: 520, y: 70 }],
      [{ x: 520, y: 70 }, { x: 750, y: 70 }],
      [{ x: 750, y: 70 }, { x: 750, y: 36 }],
      [{ x: 750, y: 36 }, { x: 820, y: 36 }],
    ]);
  });
});

describe("winRateAxis, headlineRowKeys & shortEffort", () => {
  it("zooms Y-axis cleanly to 20%–100% when all rows win >= 35%, else anchors at 0%", () => {
    expect(winRateAxis()).toEqual({ yTop: 1, yBottom: 0, yTicks: [0, 0.25, 0.5, 0.75, 1] });
    expect(winRateAxis(0.25)).toEqual({ yTop: 1, yBottom: 0, yTicks: [0, 0.25, 0.5, 0.75, 1] });
    expect(winRateAxis(0.41)).toEqual({ yTop: 1, yBottom: 0.2, yTicks: [0.2, 0.4, 0.6, 0.8, 1] });
  });

  it("selects all 22 headline/frontier configs on Season 4 (leaving 14 secondary effort waypoints)", () => {
    const { ids: frontierIds } = paretoFrontier(season4.rows);
    const headlines = headlineRowKeys(season4.rows, frontierIds);
    expect(headlines.size).toBe(22);
    expect(headlines.has("google/gemini-4-neon@high")).toBe(true);
    expect(headlines.has("google/gemini-4-neon@medium")).toBe(false);
    expect(headlines.has("google/gemini-4-neon@low")).toBe(false);
    expect(headlines.has("anthropic/claude-opus-5.5@medium")).toBe(true);
    expect(headlines.has("anthropic/claude-opus-5.5@high")).toBe(false);
    expect(headlines.has("openai/gpt-6.3-astra@medium")).toBe(true);
    expect(headlines.has("openai/gpt-6.3-astra@low")).toBe(false);
  });

  it("abbreviates medium effort to med for compact chart tags", () => {
    expect(shortEffort("low")).toBe("low");
    expect(shortEffort("medium")).toBe("med");
    expect(shortEffort("high")).toBe("high");
    expect(shortEffort(undefined)).toBe("");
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
    expect(byGuesser.size).toBe(7);
    expect(byGuesser.get("google/gemini-4-neon")).toEqual(["low", "medium", "high"]);
    expect(byGuesser.get("openai/gpt-6.2-sol")).toEqual(["low", "medium", "high"]);
    expect(byGuesser.get("anthropic/claude-opus-5.5")).toEqual(["low", "medium", "high"]);
    expect(byGuesser.get("openai/gpt-6.3-astra")).toEqual(["low", "medium"]);
    expect(byGuesser.get("thinkingmachines/inkling")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(byGuesser.get("thinkingmachines/inkling-2-small")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(byGuesser.get("thinkingmachines/inkling-2-mini")).toEqual(["low", "medium", "high", "xhigh"]);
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

  it("places labels away from avoided staircase segments and callout boxes", () => {
    const frontierPts = [
      { x: 60, y: 120 },
      { x: 62, y: 80 },
      { x: 240, y: 50 },
    ];
    const segs = stepFrontierSegments(frontierPts);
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

  it("places all Season 4 headline models across desktop widths with zero overlaps, clipping, or leader-frontier crossings", () => {
    for (const width of [768, 864, 880, 910, 960, 1024]) {
      const height = 376;
      const pad = { top: 48, right: 28, bottom: 32, left: 42 };
      const plotW = width - pad.left - pad.right;
      const plotH = height - pad.top - pad.bottom;

      const logs = season4.rows.map((r) => Math.log10(rowCost(r)));
      const rawMin = Math.min(...logs);
      const rawMax = Math.max(...logs);
      const rawSpan = rawMax - rawMin;
      const xMinLog = rawMin - Math.max(0.18, rawSpan * 0.09);
      const xMaxLog = rawMax + Math.max(0.24, rawSpan * 0.13);
      const { yTop, yBottom } = winRateAxis(Math.min(...season4.rows.map((r) => r.winRate)));
      const xOf = (cost: number) => pad.left + ((Math.log10(cost) - xMinLog) / (xMaxLog - xMinLog)) * plotW;
      const yOf = (rate: number) => pad.top + ((yTop - rate) / (yTop - yBottom)) * plotH;

      const { frontier, ids: frontierIds } = paretoFrontier(season4.rows);
      const headlineIds = headlineRowKeys(season4.rows, frontierIds);
      const allNames = season4.rows.map((r) => modelName(r.guesser));
      const counts = new Map<string, number>();
      for (const r of season4.rows) counts.set(r.guesser, (counts.get(r.guesser) ?? 0) + 1);

      const pts = season4.rows.map((r) => ({
        key: rowKey(r),
        row: r,
        x: xOf(rowCost(r)),
        y: yOf(r.winRate),
        frontier: frontierIds.has(rowKey(r)),
        headline: headlineIds.has(rowKey(r)),
        shortName: shortModelName(modelName(r.guesser), allNames),
        effortShort: shortEffort(r.effort),
        multiEffort: (counts.get(r.guesser) ?? 0) > 1,
      }));

      const frontierPts = frontier.map((r) => ({ x: xOf(rowCost(r)), y: yOf(r.winRate) }));
      const maxPointX = Math.max(...pts.map((p) => p.x));
      const frontierSegments = stepFrontierSegments(frontierPts, maxPointX);
      const ptByKey = new Map(pts.map((p) => [p.key, p]));
      const trajSegments = effortSeries(season4.rows).flatMap((s) =>
        trajectoryPath(
          s.rows.map((r) => ptByKey.get(rowKey(r))!),
          pts,
        ).avoidSegments,
      );

      const inputs: LabelInput[] = pts.map((p) => {
        if (p.frontier) {
          return {
            id: p.key,
            label: p.multiEffort ? `${p.shortName} · ${p.effortShort}` : p.shortName,
            sublabel: `${Math.round(p.row.winRate * 100)}% · ${formatCost(rowCost(p.row))}`,
            x: p.x,
            y: p.y,
            frontier: true,
            priority: "frontier",
            required: true,
            fontSize: 11.5,
          };
        }
        if (p.headline) {
          return {
            id: p.key,
            label: p.multiEffort ? `${p.shortName} · ${p.effortShort}` : p.shortName,
            x: p.x,
            y: p.y,
            frontier: false,
            priority: "headline",
            required: true,
            fontSize: 11,
          };
        }
        return {
          id: p.key,
          label: p.effortShort,
          x: p.x,
          y: p.y,
          frontier: false,
          priority: "waypoint",
          required: false,
          fontSize: 9.8,
        };
      });

      const bounds = { left: pad.left + 4, top: 8, right: width - pad.right + 4, bottom: pad.top + plotH - 2 };
      const placed = placeLabels(inputs, bounds, 11.5, pts, {
        frontierSegments,
        avoidSegments: trajSegments,
        avoidBoxes: [{ left: 0, top: 0, right: 80, bottom: 20 }],
        labelPad: 5,
      });

      // All 17 headline configs (4 frontier + 13 non-frontier) must be placed directly
      for (const p of pts) {
        if (p.headline) expect(placed.has(p.key), `w=${width} missing ${p.key}`).toBe(true);
      }

      // Zero pairwise overlaps, zero clipping, and zero leader lines crossing the Pareto staircase
      const entries = [...placed.entries()];
      for (let i = 0; i < entries.length; i++) {
        const [idA, a] = entries[i]!;
        expect(a.box.left, `w=${width} ${idA} left`).toBeGreaterThanOrEqual(bounds.left);
        expect(a.box.right, `w=${width} ${idA} right`).toBeLessThanOrEqual(bounds.right);
        expect(a.box.top, `w=${width} ${idA} top`).toBeGreaterThanOrEqual(bounds.top);
        expect(a.box.bottom, `w=${width} ${idA} bottom`).toBeLessThanOrEqual(bounds.bottom);
        if (a.leader) {
          const lA = { x: a.leader.x1, y: a.leader.y1 };
          const lB = { x: a.leader.x2, y: a.leader.y2 };
          for (const [sa, sb] of frontierSegments) {
            expect(
              segmentsIntersect(lA, lB, sa, sb),
              `w=${width} ${idA} leader crosses frontier (${sa.x},${sa.y})->(${sb.x},${sb.y})`,
            ).toBe(false);
          }
        }
        for (let j = i + 1; j < entries.length; j++) {
          const [idB, b] = entries[j]!;
          expect(rectsOverlap(a.box, b.box, 0), `w=${width} ${idA} overlaps ${idB}`).toBe(false);
        }
      }
    }
  });

  it("penalizes leader lines crossing the frontier staircase without making it a hard failure", () => {
    const frontierSegs = stepFrontierSegments([
      { x: 100, y: 200 },
      { x: 200, y: 100 },
      { x: 360, y: 80 },
    ]);

    // Dot sits just right of the vertical riser at x=200; close right slots are blocked by an obstacle box,
    // leaving a closer leader across the riser to the left vs. a farther non-crossing leader to the right.
    const preferClean = placeLabels(
      [{ id: "m", label: "Model X", x: 222, y: 150, frontier: false, priority: "headline", required: true }],
      { left: 40, top: 20, right: 420, bottom: 260 },
      11,
      [{ x: 222, y: 150 }],
      {
        frontierSegments: frontierSegs,
        avoidBoxes: [{ left: 226, top: 115, right: 270, bottom: 175 }],
      },
    );
    const clean = preferClean.get("m")!;
    expect(clean).toBeDefined();
    expect(clean.x).toBeGreaterThan(200);
    if (clean.leader) {
      const lA = { x: clean.leader.x1, y: clean.leader.y1 };
      const lB = { x: clean.leader.x2, y: clean.leader.y2 };
      for (const [sa, sb] of frontierSegs) {
        expect(segmentsIntersect(lA, lB, sa, sb)).toBe(false);
      }
    }

    // When the right side is out of bounds, a required label still crosses the frontier rather than clipping or dropping.
    const forcedCross = placeLabels(
      [{ id: "m", label: "Model X", x: 222, y: 150, frontier: false, priority: "headline", required: true }],
      { left: 40, top: 120, right: 235, bottom: 180 },
      11,
      [{ x: 222, y: 150 }],
      { frontierSegments: frontierSegs },
    );
    const forced = forcedCross.get("m")!;
    expect(forced).toBeDefined();
    expect(forced.box.left).toBeGreaterThanOrEqual(40);
    expect(forced.box.right).toBeLessThanOrEqual(235);
  });

  it("fans out crowded synthetic clusters with leader lines and zero pairwise overlaps", () => {
    const cluster = [
      { id: "m1", label: "Model A", x: 400, y: 150, frontier: false, priority: "headline" as const, required: true },
      { id: "m2", label: "Model B", x: 404, y: 154, frontier: false, priority: "headline" as const, required: true },
      { id: "m3", label: "Model C", x: 398, y: 158, frontier: false, priority: "headline" as const, required: true },
      { id: "m4", label: "Model D", x: 406, y: 146, frontier: false, priority: "headline" as const, required: true },
      { id: "m5", label: "Model E", x: 402, y: 162, frontier: false, priority: "headline" as const, required: true },
    ];
    const placed = placeLabels(cluster, { left: 40, top: 10, right: 800, bottom: 340 }, 11, cluster);
    expect(placed.size).toBe(5);
    const list = [...placed.values()];
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        expect(rectsOverlap(list[i]!.box, list[j]!.box, 0)).toBe(false);
      }
    }
    expect(list.some((p) => p.leader != null)).toBe(true);
  });
});

describe("table sorting", () => {
  const a = row("x/a", 16, 0.05, { winRate: 0.8 });
  const b = row("x/b", 15, 0.09, { winRate: 0.8 }); // same win rate, fewer turns
  const c = row("x/c", 15, 0.02, { winRate: 0.8 }); // same win and turns, cheaper
  const d = row("x/d", 18, 0.001, { winRate: 0.5 });
  const keys = (rows: LeaderboardRow[]) => rows.map(rowKey);

  it("defaults to Win % desc, ties by Turns asc then Cost asc", () => {
    expect(keys([a, b, c, d].sort(compareRows()))).toEqual(["x/c", "x/b", "x/a", "x/d"]);
    expect(keys([d, a, b, c].sort(compareRows(DEFAULT_SORT)))).toEqual(["x/c", "x/b", "x/a", "x/d"]);
  });

  it("sorts each numeric column both ways, breaking ties with the remaining columns better-first", () => {
    expect(keys([a, b, c, d].sort(compareRows({ key: "win", dir: "asc" })))).toEqual(["x/d", "x/c", "x/b", "x/a"]);
    expect(keys([a, b, c, d].sort(compareRows({ key: "turns", dir: "asc" })))).toEqual(["x/c", "x/b", "x/a", "x/d"]);
    expect(keys([a, b, c, d].sort(compareRows({ key: "turns", dir: "desc" })))).toEqual(["x/d", "x/a", "x/c", "x/b"]);
    expect(keys([a, b, c, d].sort(compareRows({ key: "cost", dir: "asc" })))).toEqual(["x/d", "x/c", "x/a", "x/b"]);
    expect(keys([a, b, c, d].sort(compareRows({ key: "cost", dir: "desc" })))).toEqual(["x/b", "x/a", "x/c", "x/d"]);
  });

  it("keeps effort levels of one model apart and stable on full ties", () => {
    const lo = row("x/m", 16, 0.05, { winRate: 0.7, effort: "low" });
    const hi = row("x/m", 16, 0.05, { winRate: 0.7, effort: "high" });
    expect(keys([lo, hi].sort(compareRows()))).toEqual(["x/m@high", "x/m@low"]);
    expect(keys([hi, lo].sort(compareRows()))).toEqual(["x/m@high", "x/m@low"]);
  });

  it("sorts legacy rows (no avgTurns) by their penalized turns", () => {
    const legacy = { ...row("x/l", 0, 0.05, { winRate: 0.9 }), avgTurns: undefined } as unknown as LeaderboardRow;
    // 0.9 * 15 + 0.1 * 21 = 15.6
    expect(keys([a, legacy].sort(compareRows({ key: "turns", dir: "asc" })))).toEqual(["x/l", "x/a"]);
  });

  it("toggles the active column and starts a new column better-first", () => {
    expect(nextSort(DEFAULT_SORT, "win")).toEqual({ key: "win", dir: "asc" });
    expect(nextSort({ key: "win", dir: "asc" }, "win")).toEqual({ key: "win", dir: "desc" });
    expect(nextSort(DEFAULT_SORT, "turns")).toEqual({ key: "turns", dir: "asc" });
    expect(nextSort(DEFAULT_SORT, "cost")).toEqual({ key: "cost", dir: "asc" });
    expect(nextSort({ key: "cost", dir: "asc" }, "cost")).toEqual({ key: "cost", dir: "desc" });
  });

  it("formats win counts, and omits them for rows without wins/games", () => {
    expect(winCounts({ wins: 32, games: 36 })).toBe("32/36");
    expect(winCounts({ wins: 0, games: 36 })).toBe("0/36");
    expect(winCounts({})).toBeNull();
    expect(winCounts({ wins: 3, games: 0 })).toBeNull();
  });

  it("orders all 36 Season 4 configs by default", () => {
    const sorted = [...season4.rows].sort(compareRows());
    expect(sorted).toHaveLength(36);
    expect(rowKey(sorted[0]!)).toBe("google/gemini-4-neon@high");
    expect(rowKey(sorted[2]!)).toBe("openai/gpt-6.2-sol@high");
    expect(rowKey(sorted.at(-1)!)).toBe("thinkingmachines/inkling@low");
  });
});
