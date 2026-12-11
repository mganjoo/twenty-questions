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

export interface LabelInput {
  id: string;
  label: string;
  x: number;
  y: number;
  frontier: boolean;
}

export interface PlacedLabel {
  x: number;
  y: number;
  anchor: "start" | "middle" | "end";
}

/** Stable unique key for a leaderboard row, distinguishing effort levels of the same model. */
export function rowKey(row: Pick<LeaderboardRow, "guesser" | "effort">): string {
  return row.effort ? `${row.guesser}@${row.effort}` : row.guesser;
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

/** Fixed 0%–100% Y-axis bounds and clean quarter ticks for win rate. */
export function winRateAxis(): { yTop: number; yBottom: number; yTicks: number[] } {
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

interface CubicSpan {
  p0: Point;
  c1: Point;
  c2: Point;
  p1: Point;
}

function monotoneHermiteCubics(points: readonly Point[]): CubicSpan[] {
  const n = points.length;
  if (n < 3) return [];

  const h: number[] = [];
  const d: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = points[i + 1]!.x - points[i]!.x;
    const dy = points[i + 1]!.y - points[i]!.y;
    h.push(dx);
    d.push(dx === 0 ? 0 : dy / dx);
  }

  const m = new Array<number>(n).fill(0);
  m[0] = d[0]!;
  m[n - 1] = d[n - 2]!;
  for (let i = 1; i < n - 1; i++) {
    const d0 = d[i - 1]!;
    const d1 = d[i]!;
    if (d0 * d1 <= 0) {
      m[i] = 0;
    } else {
      const w1 = 2 * h[i]! + h[i - 1]!;
      const w2 = h[i]! + 2 * h[i - 1]!;
      m[i] = (w1 + w2) / (w1 / d0 + w2 / d1);
    }
  }

  for (let i = 0; i < n - 1; i++) {
    const di = d[i]!;
    if (di === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const alpha = m[i]! / di;
    const beta = m[i + 1]! / di;
    const hypot = Math.hypot(alpha, beta);
    if (hypot > 3) {
      const scale = 3 / hypot;
      m[i] = scale * alpha * di;
      m[i + 1] = scale * beta * di;
    }
  }

  const spans: CubicSpan[] = [];
  for (let i = 0; i < n - 1; i++) {
    const p0 = points[i]!;
    const p1 = points[i + 1]!;
    const step = h[i]! / 3;
    spans.push({
      p0,
      c1: { x: p0.x + step, y: p0.y + step * m[i]! },
      c2: { x: p1.x - step, y: p1.y - step * m[i + 1]! },
      p1,
    });
  }
  return spans;
}

/**
 * Fritsch–Carlson monotone cubic Hermite spline (with Brodlie weighted harmonic interior tangents)
 * converted to an SVG cubic Bézier path. Never overshoots or dips non-monotonically.
 */
export function monotoneCurvePath(points: readonly Point[]): string {
  const n = points.length;
  if (n < 2) return "";
  if (n === 2) {
    const a = points[0]!;
    const b = points[1]!;
    return `M ${r2(a.x)} ${r2(a.y)} L ${r2(b.x)} ${r2(b.y)}`;
  }

  const spans = monotoneHermiteCubics(points);
  let path = `M ${r2(points[0]!.x)} ${r2(points[0]!.y)}`;
  for (const s of spans) {
    path += ` C ${r2(s.c1.x)} ${r2(s.c1.y)} ${r2(s.c2.x)} ${r2(s.c2.y)} ${r2(s.p1.x)} ${r2(s.p1.y)}`;
  }
  return path;
}

/** Samples polyline segments along a monotone frontier curve for label collision avoidance. */
export function sampleMonotoneCurve(points: readonly Point[], stepsPerSpan = 6): Segment[] {
  if (points.length < 2) return [];
  if (points.length === 2) return [[points[0]!, points[1]!]];

  const segs: Segment[] = [];
  for (const s of monotoneHermiteCubics(points)) {
    let prev = s.p0;
    for (let step = 1; step <= stepsPerSpan; step++) {
      const t = step / stepsPerSpan;
      const mt = 1 - t;
      const next: Point = {
        x: mt ** 3 * s.p0.x + 3 * mt ** 2 * t * s.c1.x + 3 * mt * t ** 2 * s.c2.x + t ** 3 * s.p1.x,
        y: mt ** 3 * s.p0.y + 3 * mt ** 2 * t * s.c1.y + 3 * mt * t ** 2 * s.c2.y + t ** 3 * s.p1.y,
      };
      segs.push([prev, next]);
      prev = next;
    }
  }
  return segs;
}

/** Closed area path beneath a monotone curve down to `baselineY`. */
export function monotoneAreaPath(points: readonly Point[], baselineY: number): string {
  const curve = monotoneCurvePath(points);
  if (!curve) return "";
  const first = points[0]!;
  const last = points[points.length - 1]!;
  return `${curve} L ${r2(last.x)} ${r2(baselineY)} L ${r2(first.x)} ${r2(baselineY)} Z`;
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
 * Shortens display names on compact/mobile charts while keeping sibling versions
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
}

const FRONTIER_CANDIDATES: readonly Candidate[] = [
  { dx: -11, dy: -9, anchor: "end" },
  { dx: 0, dy: -13, anchor: "middle" },
  { dx: 11, dy: -9, anchor: "start" },
  { dx: -12, dy: 4, anchor: "end" },
  { dx: 12, dy: 4, anchor: "start" },
  { dx: 12, dy: 11, anchor: "start" },
  { dx: 11, dy: 16, anchor: "start" },
  { dx: 0, dy: 18, anchor: "middle" },
  { dx: -11, dy: 16, anchor: "end" },
];

const DOMINATED_CANDIDATES: readonly Candidate[] = [
  { dx: 11, dy: 4, anchor: "start" },
  { dx: -11, dy: 4, anchor: "end" },
  { dx: 10, dy: 16, anchor: "start" },
  { dx: 0, dy: 18, anchor: "middle" },
  { dx: -10, dy: 16, anchor: "end" },
  { dx: 10, dy: -9, anchor: "start" },
  { dx: -10, dy: -9, anchor: "end" },
  { dx: 0, dy: -13, anchor: "middle" },
];

function boxFor(x: number, y: number, anchor: "start" | "middle" | "end", width: number, height: number): Rect {
  const left = anchor === "start" ? x : anchor === "end" ? x - width : x - width / 2;
  return { left, right: left + width, top: y - height * 0.78, bottom: y + height * 0.22 };
}

function overlaps(a: Rect, b: Rect, pad = 4): boolean {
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

export interface PlaceLabelsOptions {
  /** Curve / connector segments that labels should steer clear of (e.g. Pareto frontier, effort paths). */
  avoidSegments?: readonly Segment[];
  /** Additional static bounding boxes to avoid (e.g. floating active callout pill). */
  avoidBoxes?: readonly Rect[];
  /** Padding between placed labels in px (default 6). */
  labelPad?: number;
}

/**
 * Greedy collision-free label placement for scatter/frontier points.
 * Places frontier labels first (preferring outside/upper-left of the curve),
 * then dominated labels (preferring clear left/right/below), avoiding bounds clipping,
 * point circles, curve segments, and previously placed labels.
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
  const avoidSegments = options?.avoidSegments ?? [];
  const labelPad = options?.labelPad ?? 6;
  const charW = fontSize * 0.57;
  const lineH = fontSize + 3;

  // Frontier points get first pick of prime positions (right-to-left so rightmost top point anchors first).
  const ordered = [...items].sort((a, b) => Number(b.frontier) - Number(a.frontier) || b.x - a.x);

  for (const item of ordered) {
    const candidates = item.frontier ? FRONTIER_CANDIDATES : DOMINATED_CANDIDATES;
    const width = item.label.length * charW + 4;
    let best: { cand: Candidate; box: Rect; score: number } | null = null;

    for (let idx = 0; idx < candidates.length; idx++) {
      const cand = candidates[idx]!;
      const lx = item.x + cand.dx;
      const ly = item.y + cand.dy;
      const box = boxFor(lx, ly, cand.anchor, width, lineH);
      let score = idx * 6;

      if (box.left < bounds.left || box.right > bounds.right || box.top < bounds.top || box.bottom > bounds.bottom) {
        score += 10_000;
      }
      for (const other of boxes) {
        if (overlaps(box, other, labelPad)) score += 600;
      }
      for (const pt of obstacles) {
        const ptBox: Rect = { left: pt.x - 6, right: pt.x + 6, top: pt.y - 6, bottom: pt.y + 6 };
        if (overlaps(box, ptBox, 2)) score += 450;
      }
      if (avoidSegments.length > 0) {
        for (const [sa, sb] of avoidSegments) {
          if (segmentIntersectsRect(sa, sb, box, 4)) {
            score += 500;
            break;
          }
        }
      }

      if (!best || score < best.score) best = { cand, box, score };
    }

    // If a dominated label still collides heavily with another label, dot, curve, or clips, omit it at rest (still shown on hover).
    if (best && (item.frontier || best.score < 450)) {
      placed.set(item.id, { x: r2(item.x + best.cand.dx), y: r2(item.y + best.cand.dy), anchor: best.cand.anchor });
      boxes.push(best.box);
    }
  }

  return placed;
}
