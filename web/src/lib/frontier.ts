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

  let path = `M ${r2(points[0]!.x)} ${r2(points[0]!.y)}`;
  for (let i = 0; i < n - 1; i++) {
    const p0 = points[i]!;
    const p1 = points[i + 1]!;
    const step = h[i]! / 3;
    const cx1 = p0.x + step;
    const cy1 = p0.y + step * m[i]!;
    const cx2 = p1.x - step;
    const cy2 = p1.y - step * m[i + 1]!;
    path += ` C ${r2(cx1)} ${r2(cy1)} ${r2(cx2)} ${r2(cy2)} ${r2(p1.x)} ${r2(p1.y)}`;
  }
  return path;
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

/** Shortens display names on compact/mobile charts (e.g. "Gemini 4 Neon" -> "Neon", "Claude Fable 5.2" -> "Fable 5.2", "DeepSeek V4.1 Flash" -> "DeepSeek V4.1"). */
export function shortModelName(name: string): string {
  const stripped = name
    .replace(/^(?:Gemini\s+\d+(?:\.\d+)?|GPT-\d+(?:\.\d+)?|Claude)\s+/i, "")
    .replace(/^(DeepSeek\s+\S+)\s+Flash$/i, "$1")
    .trim();
  return stripped || name;
}

interface Candidate {
  dx: number;
  dy: number;
  anchor: "start" | "middle" | "end";
}

const FRONTIER_CANDIDATES: readonly Candidate[] = [
  { dx: -11, dy: -8, anchor: "end" },
  { dx: -12, dy: 4, anchor: "end" },
  { dx: 0, dy: -13, anchor: "middle" },
  { dx: 11, dy: -8, anchor: "start" },
  { dx: 12, dy: 4, anchor: "start" },
  { dx: 10, dy: 16, anchor: "start" },
  { dx: 0, dy: 18, anchor: "middle" },
  { dx: -10, dy: 16, anchor: "end" },
];

const DOMINATED_CANDIDATES: readonly Candidate[] = [
  { dx: 10, dy: 4, anchor: "start" },
  { dx: 9, dy: 15, anchor: "start" },
  { dx: 0, dy: 17, anchor: "middle" },
  { dx: -9, dy: 15, anchor: "end" },
  { dx: 10, dy: -8, anchor: "start" },
  { dx: -10, dy: 4, anchor: "end" },
];

function boxFor(x: number, y: number, anchor: "start" | "middle" | "end", width: number, height: number): Rect {
  const left = anchor === "start" ? x : anchor === "end" ? x - width : x - width / 2;
  return { left, right: left + width, top: y - height * 0.78, bottom: y + height * 0.22 };
}

function overlaps(a: Rect, b: Rect, pad = 4): boolean {
  return a.left - pad < b.right && a.right + pad > b.left && a.top - pad < b.bottom && a.bottom + pad > b.top;
}

/**
 * Greedy collision-free label placement for scatter/frontier points.
 * Places frontier labels first (preferring outside/upper-left of the curve),
 * then dominated labels (preferring right/below), avoiding bounds clipping,
 * point circles, and previously placed labels.
 */
export function placeLabels(
  items: readonly LabelInput[],
  bounds: Rect,
  fontSize = 11.5,
  allPoints?: readonly Point[],
): Map<string, PlacedLabel> {
  const placed = new Map<string, PlacedLabel>();
  const boxes: Rect[] = [];
  const obstacles = allPoints ?? items;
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
        if (overlaps(box, other, 4)) score += 600;
      }
      for (const pt of obstacles) {
        const ptBox: Rect = { left: pt.x - 8, right: pt.x + 8, top: pt.y - 8, bottom: pt.y + 8 };
        if (overlaps(box, ptBox, 2)) score += 450;
      }

      if (!best || score < best.score) best = { cand, box, score };
    }

    // If a dominated label still collides heavily with another label or clips, omit it at rest (still shown on hover).
    if (best && (item.frontier || best.score < 450)) {
      placed.set(item.id, { x: r2(item.x + best.cand.dx), y: r2(item.y + best.cand.dy), anchor: best.cand.anchor });
      boxes.push(best.box);
    }
  }

  return placed;
}
