import type { ReasoningEffort } from "../../../src/engine/chat";
import type { LeaderboardRow } from "../../../src/engine/scoring";

export type CostRow = Pick<LeaderboardRow, "guesser" | "winRate" | "costPerGame"> & {
  effort?: LeaderboardRow["effort"];
  winRateCi95?: number | null;
  avgTurns?: number;
  avgTurnsOnWins?: number | null;
  guesserCostPerGame?: number;
  guesserStandardCostPerGame?: number;
};

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type LabelPriority = "frontier" | "headline" | "waypoint";

export interface LabelInput {
  id: string;
  label: string;
  /** Optional second line (e.g. "89% · 25.7¢" for Pareto frontier callouts). */
  sublabel?: string;
  x: number;
  y: number;
  frontier: boolean;
  /** Placement tier: frontier > headline > waypoint. Defaults from `frontier`. */
  priority?: LabelPriority;
  /** Always place this label (using stepped offset + hairline leader if tight). */
  required?: boolean;
  /** Individual font size override (e.g. smaller compact effort tags). */
  fontSize?: number;
}

export interface LeaderLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface PlacedLabel {
  x: number;
  y: number;
  anchor: "start" | "middle" | "end";
  box: Rect;
  leader?: LeaderLine;
}

/** Stable unique key for a leaderboard row, distinguishing effort levels of the same model. */
export function rowKey(row: Pick<LeaderboardRow, "guesser" | "effort">): string {
  return row.effort ? `${row.guesser}@${row.effort}` : row.guesser;
}

/** Compact display tag for reasoning effort on chart trails (`medium` -> `med`). */
export function shortEffort(effort: ReasoningEffort | undefined): string {
  if (!effort) return "";
  return effort === "medium" ? "med" : effort;
}

/** Penalized average turns (losses count as 21), with a legacy fallback when avgTurns is absent. */
export function rowAvgTurns(
  row: Pick<LeaderboardRow, "winRate"> & { avgTurns?: number; avgTurnsOnWins?: number | null },
): number {
  if (typeof row.avgTurns === "number" && Number.isFinite(row.avgTurns)) return row.avgTurns;
  if (row.avgTurnsOnWins != null && Number.isFinite(row.avgTurnsOnWins)) {
    return row.winRate * row.avgTurnsOnWins + (1 - row.winRate) * 21;
  }
  return 21;
}

/** Format average turns to 1 decimal place (e.g. "15.9"). */
export function formatTurns(turns: number): string {
  if (!Number.isFinite(turns)) return "—";
  return turns.toFixed(1);
}

/** Guesser-only standard list cost per game in USD, falling back to billed guesser cost and total cost for older snapshots. */
export function rowCost(
  row: Pick<LeaderboardRow, "costPerGame"> & { guesserCostPerGame?: number; guesserStandardCostPerGame?: number },
): number {
  return row.guesserStandardCostPerGame ?? row.guesserCostPerGame ?? row.costPerGame;
}

/** Adaptive USD formatting: 2 decimals in cents (<1¢), 1 decimal in cents (<$1), dollars (≥$1). */
export function formatCost(usd: number): string {
  if (!Number.isFinite(usd) || usd < 0) return "—";
  if (usd < 0.01) return `${(usd * 100).toFixed(2)}¢`;
  if (usd < 1) return `${(usd * 100).toFixed(1)}¢`;
  return `$${usd.toFixed(2)}`;
}

/** Compact tick labels for powers-of-10 (and 2x/5x) cost axis ticks: 0.1¢, 1¢, 10¢, $1. */
export function formatAxisCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "";
  if (usd >= 1) {
    return Number.isInteger(usd) ? `$${usd}` : `$${Number(usd.toPrecision(2))}`;
  }
  const cents = usd * 100;
  return `${Number(cents.toPrecision(2))}¢`;
}

/**
 * Left-to-right Pareto cost frontier: positive finite cost and finite winRate, sorted by
 * cost ascending (tie-breaking by winRate descending, then avgTurns ascending), keeping a
 * point only when winRate is strictly higher (better) than the best seen so far.
 */
export function paretoFrontier<T extends CostRow>(rows: readonly T[]): { frontier: T[]; ids: Set<string> } {
  const valid = rows
    .filter((r) => {
      const c = rowCost(r);
      return Number.isFinite(c) && c > 0 && Number.isFinite(r.winRate);
    })
    .sort((a, b) => rowCost(a) - rowCost(b) || b.winRate - a.winRate || rowAvgTurns(a) - rowAvgTurns(b));

  const frontier: T[] = [];
  const ids = new Set<string>();
  let maxWinRate = -Infinity;
  for (const r of valid) {
    if (r.winRate > maxWinRate) {
      frontier.push(r);
      ids.add(rowKey(r));
      maxWinRate = r.winRate;
    }
  }
  return { frontier, ids };
}

/**
 * Selects headline configs to label with full model names: every Pareto frontier
 * config, plus the best-performing config (highest winRate, then lowest avgTurns,
 * then lowest cost) of each model. Remaining multi-effort configs act as hollow waypoints.
 */
export function headlineRowKeys<T extends CostRow>(rows: readonly T[], frontierIds: ReadonlySet<string>): Set<string> {
  const bestByGuesser = new Map<string, T>();
  for (const r of rows) {
    const prev = bestByGuesser.get(r.guesser);
    if (
      !prev ||
      r.winRate > prev.winRate ||
      (r.winRate === prev.winRate && rowAvgTurns(r) < rowAvgTurns(prev)) ||
      (r.winRate === prev.winRate && rowAvgTurns(r) === rowAvgTurns(prev) && rowCost(r) < rowCost(prev))
    ) {
      bestByGuesser.set(r.guesser, r);
    }
  }
  const keys = new Set<string>(frontierIds);
  for (const r of bestByGuesser.values()) {
    keys.add(rowKey(r));
  }
  return keys;
}

/**
 * Clean win-rate Y-axis bounds and ticks. Anchors at 0%–100% by default, or zooms
 * cleanly to 20%–100% (20% steps) when every plotted config wins at least 35% of games
 * so dense mid/upper bands have room to breathe.
 */
export function winRateAxis(minRate?: number): { yTop: number; yBottom: number; yTicks: number[] } {
  if (typeof minRate === "number" && Number.isFinite(minRate) && minRate >= 0.35) {
    return { yTop: 1, yBottom: 0.2, yTicks: [0.2, 0.4, 0.6, 0.8, 1] };
  }
  return { yTop: 1, yBottom: 0, yTicks: [0, 0.25, 0.5, 0.75, 1] };
}

/**
 * Adaptive inverted Y-axis bounds and clean tick values for average turns.
 * Bottom is always 21 (all losses); top is a round bound below the best model's turns.
 */
export function turnsAxis(minTurns: number): { yTop: number; yBottom: number; yTicks: number[] } {
  const yBottom = 21;
  const clampedMin = Number.isFinite(minTurns) ? Math.min(yBottom - 1, Math.max(1, minTurns)) : 14;
  const rawTop = Math.max(1, Math.floor(clampedMin - 1.5));
  let yTop = rawTop >= 2 ? rawTop - (rawTop % 2) : 1;
  if (yBottom - yTop < 3) yTop = 18;

  const span = yBottom - yTop;
  const yTicks: number[] = [];
  if (span <= 4) {
    for (let t = yTop; t <= yBottom; t += 1) yTicks.push(t);
  } else if (span <= 9) {
    for (let t = yTop; t < yBottom; t += 2) yTicks.push(t);
  } else if (span <= 15) {
    const rem = (yBottom - yTop) % 3;
    if (rem !== 0) yTop = Math.max(0, yTop - (3 - rem));
    for (let t = yTop; t <= yBottom; t += 3) yTicks.push(t);
  } else {
    yTop = 1;
    yTicks.push(1, 6, 11, 16, 21);
  }
  return { yTop, yBottom, yTicks };
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export type Segment = readonly [Point, Point];

const EFFORT_RANK: Readonly<Record<string, number>> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
};

export interface EffortSeries<T extends CostRow> {
  guesser: string;
  rows: T[];
}

/**
 * Groups plottable rows by model (`guesser`) and returns series for models with
 * at least 2 configs, ordered from lowest to highest reasoning effort
 * (`none → low → medium → high → xhigh`, tie-breaking by cost ascending).
 */
export function effortSeries<T extends CostRow>(rows: readonly T[]): EffortSeries<T>[] {
  const byGuesser = new Map<string, T[]>();
  for (const r of rows) {
    const c = rowCost(r);
    if (!Number.isFinite(c) || c <= 0 || !Number.isFinite(r.winRate)) continue;
    const list = byGuesser.get(r.guesser);
    if (list) list.push(r);
    else byGuesser.set(r.guesser, [r]);
  }

  const series: EffortSeries<T>[] = [];
  for (const [guesser, list] of byGuesser) {
    if (list.length < 2) continue;
    const ordered = [...list].sort((a, b) => {
      const ra = a.effort != null && Object.hasOwn(EFFORT_RANK, a.effort) ? EFFORT_RANK[a.effort]! : 99;
      const rb = b.effort != null && Object.hasOwn(EFFORT_RANK, b.effort) ? EFFORT_RANK[b.effort]! : 99;
      return ra - rb || rowCost(a) - rowCost(b);
    });
    series.push({ guesser, rows: ordered });
  }
  return series;
}

export interface TrajectorySegment {
  from: Point;
  to: Point;
  mid: Point;
  angleDeg: number;
  length: number;
}

export interface TrajectoryResult {
  path: string;
  segments: TrajectorySegment[];
  avoidSegments: Segment[];
}

function pointToSegmentDist(p: Point, a: Point, b: Point): { dist: number; t: number } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-9) return { dist: Math.hypot(p.x - a.x, p.y - a.y), t: 0 };
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return { dist: Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy)), t };
}

function quadPoint(a: Point, c: Point, b: Point, t: number): Point {
  const mt = 1 - t;
  return {
    x: mt * mt * a.x + 2 * mt * t * c.x + t * t * b.x,
    y: mt * mt * a.y + 2 * mt * t * c.y + t * t * b.y,
  };
}

/**
 * Builds an SVG path connecting a model's effort levels in order (low -> medium -> high).
 * Uses straight segments by default, gently bowing with a quadratic Bézier around any
 * unrelated point that sits directly on a segment's interior so it never appears to pass
 * through another model's dot.
 */
export function trajectoryPath(points: readonly Point[], obstacles?: readonly Point[]): TrajectoryResult {
  if (points.length < 2) return { path: "", segments: [], avoidSegments: [] };

  const foreign = (obstacles ?? []).filter((o) => !points.some((p) => Math.hypot(o.x - p.x, o.y - p.y) < 1));
  let path = `M ${r2(points[0]!.x)} ${r2(points[0]!.y)}`;
  const segments: TrajectorySegment[] = [];
  const avoidSegments: Segment[] = [];

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 0.5) continue;

    const blocked = foreign.some((o) => {
      const { dist, t } = pointToSegmentDist(o, a, b);
      return t > 0.08 && t < 0.92 && dist < 8.5;
    });

    const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
    if (!blocked) {
      path += ` L ${r2(b.x)} ${r2(b.y)}`;
      segments.push({
        from: a,
        to: b,
        mid: { x: r2((a.x + b.x) / 2), y: r2((a.y + b.y) / 2) },
        angleDeg: r2(angleDeg),
        length: r2(len),
      });
      avoidSegments.push([a, b]);
      continue;
    }

    const nx = -dy / len;
    const ny = dx / len;
    const bow = Math.min(20, Math.max(12, len * 0.45));
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    const cPos: Point = { x: mx + nx * bow, y: my + ny * bow };
    const cNeg: Point = { x: mx - nx * bow, y: my - ny * bow };

    const minClearance = (ctrl: Point) => {
      let minD = Infinity;
      for (const s of [0.25, 0.5, 0.75]) {
        const pt = quadPoint(a, ctrl, b, s);
        for (const o of foreign) {
          const d = Math.hypot(o.x - pt.x, o.y - pt.y);
          if (d < minD) minD = d;
        }
      }
      return minD;
    };

    const ctrl = minClearance(cPos) >= minClearance(cNeg) ? cPos : cNeg;
    path += ` Q ${r2(ctrl.x)} ${r2(ctrl.y)} ${r2(b.x)} ${r2(b.y)}`;
    const mid = quadPoint(a, ctrl, b, 0.5);
    segments.push({
      from: a,
      to: b,
      mid: { x: r2(mid.x), y: r2(mid.y) },
      angleDeg: r2(angleDeg),
      length: r2(len),
    });

    let prev = a;
    for (let step = 1; step <= 4; step++) {
      const next = quadPoint(a, ctrl, b, step / 4);
      avoidSegments.push([prev, next]);
      prev = next;
    }
  }

  return { path, segments, avoidSegments };
}

/**
 * Step-function Pareto staircase path: holds each frontier point's win rate horizontally
 * to the next costlier frontier point, then steps vertically up (`H x_i V y_i`).
 * Optionally extends the top shelf horizontally to `extendToX` (e.g. over pricier dominated points).
 */
export function stepFrontierPath(points: readonly Point[], extendToX?: number): string {
  if (points.length === 0) return "";
  const first = points[0]!;
  if (points.length === 1) {
    if (extendToX != null && extendToX > first.x + 0.5) {
      return `M ${r2(first.x)} ${r2(first.y)} H ${r2(extendToX)}`;
    }
    return "";
  }

  let path = `M ${r2(first.x)} ${r2(first.y)}`;
  for (let i = 1; i < points.length; i++) {
    const curr = points[i]!;
    path += ` H ${r2(curr.x)} V ${r2(curr.y)}`;
  }
  const last = points[points.length - 1]!;
  if (extendToX != null && extendToX > last.x + 0.5) {
    path += ` H ${r2(extendToX)}`;
  }
  return path;
}

/** Exact horizontal and vertical staircase segments for label collision avoidance. */
export function stepFrontierSegments(points: readonly Point[], extendToX?: number): Segment[] {
  if (points.length === 0) return [];
  const segs: Segment[] = [];
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    const corner: Point = { x: curr.x, y: prev.y };
    if (Math.hypot(corner.x - prev.x, corner.y - prev.y) >= 0.5) segs.push([prev, corner]);
    if (Math.hypot(curr.x - corner.x, curr.y - corner.y) >= 0.5) segs.push([corner, curr]);
  }
  const last = points[points.length - 1]!;
  if (extendToX != null && extendToX > last.x + 0.5) {
    segs.push([last, { x: extendToX, y: last.y }]);
  }
  return segs;
}

/** Closed area wash path beneath a step-function Pareto staircase down to `baselineY`. */
export function stepFrontierAreaPath(points: readonly Point[], baselineY: number, extendToX?: number): string {
  const staircase = stepFrontierPath(points, extendToX);
  if (!staircase) return "";
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const endX = extendToX != null && extendToX > last.x + 0.5 ? extendToX : last.x;
  return `${staircase} L ${r2(endX)} ${r2(baselineY)} L ${r2(first.x)} ${r2(baselineY)} Z`;
}

/** Clean log₁₀ tick values in USD within [minLog, maxLog]. */
export function logTicks(minLog: number, maxLog: number): number[] {
  const startExp = Math.ceil(minLog);
  const endExp = Math.floor(maxLog);
  const decades: number[] = [];
  for (let e = startExp; e <= endExp; e++) decades.push(10 ** e);
  if (decades.length >= 2) return decades;

  // Narrower than 2 decades: add 2× and 5× ticks so the axis still reads clearly.
  const fine: number[] = [];
  for (let e = Math.floor(minLog) - 1; e <= Math.ceil(maxLog) + 1; e++) {
    for (const mult of [1, 2, 5]) {
      const v = mult * 10 ** e;
      const lv = Math.log10(v);
      if (lv >= minLog + 0.02 && lv <= maxLog - 0.02) fine.push(v);
    }
  }
  return fine;
}

function baseShortModelName(name: string): string {
  const gpt = name.match(/^GPT-(\d+(?:\.\d+)?)\s+(.+)$/i);
  if (gpt) return `${gpt[2]!.trim()} ${gpt[1]!}`;
  const stripped = name
    .replace(/^(?:Gemini\s+\d+(?:\.\d+)?|Claude)\s+/i, "")
    .replace(/^(DeepSeek\s+\S+)\s+Flash$/i, "$1")
    .trim();
  return stripped || name;
}

/**
 * Shortens display names on charts while keeping sibling versions
 * distinct (e.g. "GPT-6.2 Astra" -> "Astra 6.2", "GPT-6.3 Astra" -> "Astra 6.3",
 * "Gemini 4 Neon" -> "Neon", "Claude Fable 5.2" -> "Fable 5.2", "DeepSeek V4.1 Flash" -> "DeepSeek V4.1").
 * When `allNames` is provided, also restores version numbers on any remaining collision (e.g. two Gemini Flash versions).
 */
export function shortModelName(name: string, allNames?: readonly string[]): string {
  const base = baseShortModelName(name);
  if (allNames) {
    const collides = allNames.some((other) => other !== name && baseShortModelName(other) === base);
    if (collides) {
      const gemini = name.match(/^Gemini\s+(\d+(?:\.\d+)?)\s+(.+)$/i);
      if (gemini) return `${gemini[2]!.trim()} ${gemini[1]!}`;
    }
  }
  return base;
}

interface Candidate {
  dx: number;
  dy: number;
  anchor: "start" | "middle" | "end";
  baseCost: number;
  leader?: boolean;
}

function frontierCandidates(hasSublabel: boolean): readonly Candidate[] {
  const subShift = hasSublabel ? 13 : 0;
  return [
    // Ring 1: direct callouts outside/around the staircase corner
    { dx: -13, dy: -11 - subShift, anchor: "end", baseCost: 0 },
    { dx: 0, dy: -15 - subShift, anchor: "middle", baseCost: 6 },
    { dx: 13, dy: -11 - subShift, anchor: "start", baseCost: 12 },
    { dx: 15, dy: hasSublabel ? -3 : 4, anchor: "start", baseCost: 18 },
    { dx: -15, dy: hasSublabel ? -3 : 4, anchor: "end", baseCost: 24 },
    { dx: 13, dy: 16, anchor: "start", baseCost: 30 },
    { dx: -13, dy: 16, anchor: "end", baseCost: 36 },
    { dx: 0, dy: 21, anchor: "middle", baseCost: 42 },
    // Ring 2: slightly offset with a subtle hairline connector if tight
    { dx: -24, dy: -22 - subShift, anchor: "end", baseCost: 65, leader: true },
    { dx: 24, dy: -22 - subShift, anchor: "start", baseCost: 70, leader: true },
    { dx: 28, dy: hasSublabel ? -4 : 4, anchor: "start", baseCost: 75, leader: true },
    { dx: -28, dy: hasSublabel ? -4 : 4, anchor: "end", baseCost: 80, leader: true },
    { dx: 22, dy: 26, anchor: "start", baseCost: 85, leader: true },
    { dx: -22, dy: 26, anchor: "end", baseCost: 90, leader: true },
    // Ring 3: wider escape ring for tightly clustered frontier corners
    { dx: 32, dy: 12, anchor: "start", baseCost: 98, leader: true },
    { dx: -30, dy: 24, anchor: "start", baseCost: 102, leader: true },
    { dx: -44, dy: 26, anchor: "start", baseCost: 106, leader: true },
    { dx: 0, dy: -38 - subShift, anchor: "middle", baseCost: 110, leader: true },
    { dx: -16, dy: -42 - subShift, anchor: "start", baseCost: 115, leader: true },
    { dx: 40, dy: -36 - subShift, anchor: "start", baseCost: 120, leader: true },
    { dx: -40, dy: -36 - subShift, anchor: "end", baseCost: 124, leader: true },
    { dx: 46, dy: hasSublabel ? -4 : 4, anchor: "start", baseCost: 128, leader: true },
    { dx: -46, dy: hasSublabel ? -4 : 4, anchor: "end", baseCost: 132, leader: true },
    { dx: 48, dy: 6, anchor: "start", baseCost: 133, leader: true },
    { dx: 52, dy: 12, anchor: "start", baseCost: 134, leader: true },
    { dx: 36, dy: 40, anchor: "start", baseCost: 136, leader: true },
    { dx: -36, dy: 40, anchor: "end", baseCost: 140, leader: true },
    { dx: 0, dy: 44, anchor: "middle", baseCost: 144, leader: true },
    { dx: 0, dy: 54, anchor: "middle", baseCost: 148, leader: true },
    { dx: -44, dy: 54, anchor: "start", baseCost: 150, leader: true },
    { dx: 48, dy: 56, anchor: "start", baseCost: 152, leader: true },
    { dx: -44, dy: -66 - subShift, anchor: "start", baseCost: 155, leader: true },
    { dx: -16, dy: -68 - subShift, anchor: "start", baseCost: 160, leader: true },
    { dx: 58, dy: 46, anchor: "start", baseCost: 165, leader: true },
    { dx: 64, dy: 22, anchor: "start", baseCost: 170, leader: true },
    { dx: 64, dy: 28, anchor: "start", baseCost: 172, leader: true },
    { dx: 76, dy: 8, anchor: "start", baseCost: 175, leader: true },
    { dx: 84, dy: 42, anchor: "start", baseCost: 178, leader: true },
    { dx: 108, dy: 42, anchor: "start", baseCost: 182, leader: true },
    { dx: 124, dy: 54, anchor: "start", baseCost: 184, leader: true },
    { dx: -24, dy: -94 - subShift, anchor: "start", baseCost: 185, leader: true },
    { dx: -56, dy: -94 - subShift, anchor: "start", baseCost: 190, leader: true },
  ];
}

const HEADLINE_CANDIDATES: readonly Candidate[] = [
  // Ring 1: immediate neighbors (no leader line)
  { dx: 10, dy: 4, anchor: "start", baseCost: 0 },
  { dx: -10, dy: 4, anchor: "end", baseCost: 4 },
  { dx: 10, dy: -9, anchor: "start", baseCost: 10 },
  { dx: -10, dy: -9, anchor: "end", baseCost: 14 },
  { dx: 10, dy: 16, anchor: "start", baseCost: 18 },
  { dx: -10, dy: 16, anchor: "end", baseCost: 22 },
  { dx: 0, dy: -12, anchor: "middle", baseCost: 26 },
  { dx: 0, dy: 17, anchor: "middle", baseCost: 30 },
  // Ring 2: stepped positions with subtle hairline leader
  { dx: 24, dy: -15, anchor: "start", baseCost: 65, leader: true },
  { dx: -24, dy: -15, anchor: "end", baseCost: 68, leader: true },
  { dx: 26, dy: 4, anchor: "start", baseCost: 72, leader: true },
  { dx: -26, dy: 4, anchor: "end", baseCost: 75, leader: true },
  { dx: 24, dy: 22, anchor: "start", baseCost: 78, leader: true },
  { dx: -24, dy: 22, anchor: "end", baseCost: 82, leader: true },
  { dx: 0, dy: -26, anchor: "middle", baseCost: 86, leader: true },
  { dx: 0, dy: 29, anchor: "middle", baseCost: 90, leader: true },
  { dx: 38, dy: -22, anchor: "start", baseCost: 105, leader: true },
  { dx: -38, dy: -22, anchor: "end", baseCost: 108, leader: true },
  { dx: 38, dy: 28, anchor: "start", baseCost: 112, leader: true },
  { dx: -38, dy: 28, anchor: "end", baseCost: 115, leader: true },
  { dx: 42, dy: 10, anchor: "start", baseCost: 122, leader: true },
  { dx: -42, dy: 10, anchor: "end", baseCost: 125, leader: true },
  { dx: 42, dy: -10, anchor: "start", baseCost: 128, leader: true },
  { dx: -42, dy: -10, anchor: "end", baseCost: 131, leader: true },
  { dx: 42, dy: 36, anchor: "start", baseCost: 138, leader: true },
  { dx: -42, dy: 36, anchor: "end", baseCost: 141, leader: true },
  // Ring 3: wider escape ring for very dense future clusters
  { dx: 50, dy: -10, anchor: "start", baseCost: 150, leader: true },
  { dx: -50, dy: -10, anchor: "end", baseCost: 154, leader: true },
  { dx: 54, dy: 10, anchor: "start", baseCost: 156, leader: true },
  { dx: -54, dy: 10, anchor: "end", baseCost: 160, leader: true },
  { dx: 50, dy: 16, anchor: "start", baseCost: 158, leader: true },
  { dx: -50, dy: 16, anchor: "end", baseCost: 162, leader: true },
  { dx: 30, dy: -38, anchor: "start", baseCost: 166, leader: true },
  { dx: -30, dy: -38, anchor: "end", baseCost: 170, leader: true },
  { dx: 30, dy: 42, anchor: "start", baseCost: 174, leader: true },
  { dx: -30, dy: 42, anchor: "end", baseCost: 178, leader: true },
  { dx: 66, dy: 10, anchor: "start", baseCost: 190, leader: true },
  { dx: -66, dy: 10, anchor: "end", baseCost: 193, leader: true },
  { dx: 66, dy: -24, anchor: "start", baseCost: 195, leader: true },
  { dx: -66, dy: -24, anchor: "end", baseCost: 198, leader: true },
  { dx: 66, dy: 28, anchor: "start", baseCost: 202, leader: true },
  { dx: -66, dy: 28, anchor: "end", baseCost: 206, leader: true },
  { dx: 0, dy: -44, anchor: "middle", baseCost: 210, leader: true },
  { dx: 0, dy: 48, anchor: "middle", baseCost: 214, leader: true },
  { dx: 24, dy: 54, anchor: "start", baseCost: 218, leader: true },
  { dx: -24, dy: 54, anchor: "end", baseCost: 222, leader: true },
  { dx: 0, dy: 60, anchor: "middle", baseCost: 226, leader: true },
];

const WAYPOINT_CANDIDATES: readonly Candidate[] = [
  { dx: 8, dy: 3.5, anchor: "start", baseCost: 0 },
  { dx: -8, dy: 3.5, anchor: "end", baseCost: 4 },
  { dx: 7, dy: 13, anchor: "start", baseCost: 10 },
  { dx: -7, dy: 13, anchor: "end", baseCost: 14 },
  { dx: 7, dy: -7, anchor: "start", baseCost: 18 },
  { dx: -7, dy: -7, anchor: "end", baseCost: 22 },
  { dx: 0, dy: 14.5, anchor: "middle", baseCost: 26 },
  { dx: 0, dy: -9.5, anchor: "middle", baseCost: 30 },
];

function boxFor(
  x: number,
  y: number,
  anchor: "start" | "middle" | "end",
  width: number,
  fontSize: number,
  sublineStep: number,
): Rect {
  const left = anchor === "start" ? x : anchor === "end" ? x - width : x - width / 2;
  return {
    left,
    right: left + width,
    top: y - fontSize * 0.84,
    bottom: y + fontSize * 0.28 + sublineStep,
  };
}

export function rectsOverlap(a: Rect, b: Rect, pad = 0): boolean {
  return a.left - pad < b.right && a.right + pad > b.left && a.top - pad < b.bottom && a.bottom + pad > b.top;
}

function segmentIntersectsRect(a: Point, b: Point, r: Rect, pad = 2): boolean {
  const minX = r.left - pad;
  const maxX = r.right + pad;
  const minY = r.top - pad;
  const maxY = r.bottom + pad;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const checks: Array<[number, number]> = [
    [-dx, a.x - minX],
    [dx, maxX - a.x],
    [-dy, a.y - minY],
    [dy, maxY - a.y],
  ];
  for (const [p, q] of checks) {
    if (Math.abs(p) <= 1e-9) {
      if (q < 0) return false;
    } else {
      const t = q / p;
      if (p < 0) {
        if (t > t1) return false;
        if (t > t0) t0 = t;
      } else {
        if (t < t0) return false;
        if (t < t1) t1 = t;
      }
    }
  }
  return t0 <= t1;
}

/** Returns true if closed line segments `ab` and `cd` cross or touch (including at corners/endpoints). */
export function segmentsIntersect(a: Point, b: Point, c: Point, d: Point): boolean {
  const cross = (p: Point, q: Point, r: Point) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const onSeg = (p: Point, q: Point, r: Point) =>
    r.x >= Math.min(p.x, q.x) - 1e-6 &&
    r.x <= Math.max(p.x, q.x) + 1e-6 &&
    r.y >= Math.min(p.y, q.y) - 1e-6 &&
    r.y <= Math.max(p.y, q.y) + 1e-6;
  const d1 = cross(a, b, c);
  const d2 = cross(a, b, d);
  const d3 = cross(c, d, a);
  const d4 = cross(c, d, b);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return true;
  }
  if (Math.abs(d1) <= 1e-6 && onSeg(a, b, c)) return true;
  if (Math.abs(d2) <= 1e-6 && onSeg(a, b, d)) return true;
  if (Math.abs(d3) <= 1e-6 && onSeg(c, d, a)) return true;
  if (Math.abs(d4) <= 1e-6 && onSeg(c, d, b)) return true;
  return false;
}

function computeLeader(
  dot: Point,
  box: Rect,
  anchor: "start" | "middle" | "end",
  dy: number,
  startGap: number,
): LeaderLine | undefined {
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  let tx: number;
  let ty: number;
  if (anchor === "start") {
    tx = box.left - 3;
    ty = clamp(dot.y, box.top + 4, box.bottom - 4);
  } else if (anchor === "end") {
    tx = box.right + 3;
    ty = clamp(dot.y, box.top + 4, box.bottom - 4);
  } else {
    tx = clamp(dot.x, box.left + 4, box.right - 4);
    ty = dy < 0 ? box.bottom + 3 : box.top - 3;
  }
  const dx = tx - dot.x;
  const ddy = ty - dot.y;
  const dist = Math.hypot(dx, ddy);
  if (dist < startGap + 5) return undefined;
  const sx = dot.x + (dx / dist) * startGap;
  const sy = dot.y + (ddy / dist) * startGap;
  return { x1: r2(sx), y1: r2(sy), x2: r2(tx), y2: r2(ty) };
}

export interface PlaceLabelsOptions {
  /** Frontier staircase segments that labels and leader lines strongly avoid crossing. */
  frontierSegments?: readonly Segment[];
  /** Additional connector segments that labels should steer clear of (e.g. effort trajectories). */
  avoidSegments?: readonly Segment[];
  /** Additional static bounding boxes to avoid (e.g. floating active callout pill, axis title). */
  avoidBoxes?: readonly Rect[];
  /** Padding between placed labels in px (default 5). */
  labelPad?: number;
}

const PRIORITY_RANK: Readonly<Record<LabelPriority, number>> = {
  frontier: 0,
  headline: 1,
  waypoint: 2,
};

/**
 * Adaptive collision-free label placement for scatter/frontier charts.
 * Places frontier callouts first, then crowded headline models (falling back to stepped
 * positions with subtle hairline leaders when tight), then compact effort waypoint tags.
 */
export function placeLabels(
  items: readonly LabelInput[],
  bounds: Rect,
  fontSize = 11.5,
  allPoints?: readonly Point[],
  options?: PlaceLabelsOptions,
): Map<string, PlacedLabel> {
  const placed = new Map<string, PlacedLabel>();
  const boxes: Rect[] = [...(options?.avoidBoxes ?? [])];
  const obstacles = allPoints ?? items;
  const frontierSegments = options?.frontierSegments ?? [];
  const avoidSegments = options?.avoidSegments ?? [];
  const leaderSegments: Segment[] = [];
  const labelPad = options?.labelPad ?? 5;

  const crowding = new Map<string, number>();
  for (const item of items) {
    let near = 0;
    for (const pt of obstacles) {
      if (Math.hypot(pt.x - item.x, pt.y - item.y) <= 48) near++;
    }
    crowding.set(item.id, near);
  }

  const priorityOf = (item: LabelInput): LabelPriority => item.priority ?? (item.frontier ? "frontier" : "headline");

  const ordered = [...items].sort((a, b) => {
    const pa = PRIORITY_RANK[priorityOf(a)];
    const pb = PRIORITY_RANK[priorityOf(b)];
    if (pa !== pb) return pa - pb;
    if (pa === 0) return b.x - a.x;
    const ca = crowding.get(a.id) ?? 0;
    const cb = crowding.get(b.id) ?? 0;
    return cb - ca || a.y - b.y || a.x - b.x;
  });

  for (const item of ordered) {
    const prio = priorityOf(item);
    const fs = item.fontSize ?? fontSize;
    const charW = fs * 0.59;
    const subFs = Math.max(9.5, fs - 0.8);
    const subCharW = subFs * 0.6;
    const w1 = item.label.length * charW + 4;
    const w2 = item.sublabel ? item.sublabel.length * subCharW + 4 : 0;
    const width = Math.max(w1, w2);
    const sublineStep = item.sublabel ? subFs + 3.5 : 0;
    const required = item.required ?? prio === "frontier";

    const candidates =
      prio === "frontier"
        ? frontierCandidates(Boolean(item.sublabel))
        : prio === "waypoint"
          ? WAYPOINT_CANDIDATES
          : HEADLINE_CANDIDATES;

    let best: { cand: Candidate; box: Rect; score: number; leader?: LeaderLine } | null = null;

    for (const cand of candidates) {
      const lx = item.x + cand.dx;
      const ly = item.y + cand.dy;
      const box = boxFor(lx, ly, cand.anchor, width, fs, sublineStep);
      let score = cand.baseCost;

      if (box.left < bounds.left || box.right > bounds.right || box.top < bounds.top || box.bottom > bounds.bottom) {
        score += 50_000;
      }
      for (const other of boxes) {
        if (rectsOverlap(box, other, labelPad)) score += 12_000;
      }
      const dotR = prio === "waypoint" ? 5 : 6.5;
      for (const pt of obstacles) {
        const ptBox: Rect = { left: pt.x - dotR, right: pt.x + dotR, top: pt.y - dotR, bottom: pt.y + dotR };
        if (rectsOverlap(box, ptBox, 2)) score += 2_500;
      }
      for (const [sa, sb] of frontierSegments) {
        if (segmentIntersectsRect(sa, sb, box, prio === "waypoint" ? 2.5 : 3.5)) {
          score += prio === "waypoint" ? 1_200 : 1_600;
          break;
        }
      }
      for (const [sa, sb] of avoidSegments) {
        if (segmentIntersectsRect(sa, sb, box, prio === "waypoint" ? 2.5 : 3.5)) {
          score += prio === "waypoint" ? 1_100 : 1_400;
          break;
        }
      }
      for (const [la, lb] of leaderSegments) {
        if (segmentIntersectsRect(la, lb, box, 2)) {
          score += 350;
          break;
        }
      }

      const leader = cand.leader
        ? computeLeader({ x: item.x, y: item.y }, box, cand.anchor, cand.dy, item.frontier ? 11.5 : 6.5)
        : undefined;
      if (leader) {
        const dot: Point = { x: item.x, y: item.y };
        const lA: Point = { x: leader.x1, y: leader.y1 };
        const lB: Point = { x: leader.x2, y: leader.y2 };
        for (const other of boxes) {
          if (segmentIntersectsRect(lA, lB, other, 1)) {
            score += 350;
            break;
          }
        }
        for (const pt of obstacles) {
          if (Math.hypot(pt.x - item.x, pt.y - item.y) < 1) continue;
          const { dist } = pointToSegmentDist(pt, lA, lB);
          if (dist < 7) {
            score += 1_200;
            break;
          }
        }
        for (const [sa, sb] of frontierSegments) {
          // If the dot itself lies on this frontier segment (frontier point or tied win rate), test the offset leader so
          // only leaders running along/back across the staircase are penalized; otherwise test from the dot center so
          // points within `startGap` of the staircase cannot sneak a leader across it.
          const origin = pointToSegmentDist(dot, sa, sb).dist < 0.5 ? lA : dot;
          if (segmentsIntersect(origin, lB, sa, sb)) {
            score += 6_000;
            break;
          }
        }
        for (const [sa, sb] of avoidSegments) {
          if (segmentsIntersect(lA, lB, sa, sb)) {
            score += 260;
            break;
          }
        }
      }

      if (!best || score < best.score) best = { cand, box, score, leader };
    }

    if (best && (required || best.score < 1_000)) {
      placed.set(item.id, {
        x: r2(item.x + best.cand.dx),
        y: r2(item.y + best.cand.dy),
        anchor: best.cand.anchor,
        box: best.box,
        ...(best.leader ? { leader: best.leader } : {}),
      });
      boxes.push(best.box);
      if (best.leader) {
        leaderSegments.push([
          { x: best.leader.x1, y: best.leader.y1 },
          { x: best.leader.x2, y: best.leader.y2 },
        ]);
      }
    }
  }

  return placed;
}

export type SortKey = "win" | "turns" | "cost";
export type SortDir = "asc" | "desc";
export interface TableSort {
  key: SortKey;
  dir: SortDir;
}

/** Direction a column starts in when first clicked: the "better first" order. */
export const SORT_START: Readonly<Record<SortKey, SortDir>> = { win: "desc", turns: "asc", cost: "asc" };

export const DEFAULT_SORT: TableSort = { key: "win", dir: "desc" };

type SortableRow = Pick<LeaderboardRow, "guesser" | "effort" | "winRate" | "costPerGame"> & {
  avgTurns?: number;
  avgTurnsOnWins?: number | null;
  guesserCostPerGame?: number;
  guesserStandardCostPerGame?: number;
};

const SORT_VALUE: Readonly<Record<SortKey, (r: SortableRow) => number>> = {
  win: (r) => r.winRate,
  turns: (r) => rowAvgTurns(r),
  cost: (r) => rowCost(r),
};

const TIE_ORDER: readonly SortKey[] = ["win", "turns", "cost"];

/**
 * Table comparator: the chosen column in the chosen direction, then ties broken by the
 * remaining columns in their better-first order (Win % desc, Turns asc, Cost asc), then
 * by row key so the order is stable. Non-finite values always sink to the bottom.
 */
export function compareRows(sort: TableSort = DEFAULT_SORT): (a: SortableRow, b: SortableRow) => number {
  const by = (key: SortKey, dir: SortDir) => (a: SortableRow, b: SortableRow) => {
    const va = SORT_VALUE[key](a);
    const vb = SORT_VALUE[key](b);
    const fa = Number.isFinite(va);
    const fb = Number.isFinite(vb);
    if (!fa || !fb) return fa === fb ? 0 : fa ? -1 : 1;
    return dir === "asc" ? va - vb : vb - va;
  };
  const chain = [by(sort.key, sort.dir), ...TIE_ORDER.filter((k) => k !== sort.key).map((k) => by(k, SORT_START[k]))];
  return (a, b) => {
    for (const cmp of chain) {
      const d = cmp(a, b);
      if (d !== 0) return d;
    }
    const ka = rowKey(a);
    const kb = rowKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  };
}

/** Next sort after clicking a column header: toggle the active column, else start the new one better-first. */
export function nextSort(current: TableSort, key: SortKey): TableSort {
  if (current.key === key) return { key, dir: current.dir === "asc" ? "desc" : "asc" };
  return { key, dir: SORT_START[key] };
}

/** `89% (32/36)` text parts; counts are omitted when the row lacks wins/games (older seasons). */
export function winCounts(row: { wins?: number; games?: number }): string | null {
  const { wins, games } = row;
  if (typeof wins !== "number" || typeof games !== "number" || !Number.isFinite(wins) || !(games > 0)) return null;
  return `${wins}/${games}`;
}
