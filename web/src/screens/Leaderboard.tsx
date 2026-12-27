import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReasoningEffort } from "../../../src/engine/chat";
import type { LeaderboardRow } from "../../../src/engine/scoring";
import { modelName } from "../lib/clients";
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
  type PlacedLabel,
  placeLabels,
  type Rect,
  rectsOverlap,
  rowAvgTurns,
  rowCost,
  rowKey,
  shortEffort,
  shortModelName,
  type SortKey,
  stepFrontierAreaPath,
  stepFrontierPath,
  stepFrontierSegments,
  type TableSort,
  trajectoryPath,
  winCounts,
  winRateAxis,
} from "../lib/frontier";
import { Back, Link } from "../ui";

export interface Replay {
  id: string;
  guesser: string;
  guesserEffort?: ReasoningEffort;
  target: { title: string };
  outcome: string;
  turnsUsed: number;
}

export interface Board {
  season: string;
  run: string;
  rows: LeaderboardRow[];
  replays: Replay[];
}

export async function loadBoard(): Promise<Board | null> {
  try {
    const idx = await (await fetch("/data/index.json")).json();
    return await (await fetch(`/data/${idx.latest.season}/${idx.latest.run}/leaderboard.json`)).json();
  } catch {
    return null;
  }
}

function mixFrontierColor(t: number): string {
  const c = Math.max(0, Math.min(1, t));
  const r = Math.round(124 + (255 - 124) * c);
  const g = Math.round(108 + (139 - 108) * c);
  const b = Math.round(255 + (208 - 255) * c);
  return `rgb(${r}, ${g}, ${b})`;
}

interface ChartProps {
  rows: LeaderboardRow[];
  active: string | null;
  onActive: (key: string | null) => void;
}

function CostFrontierChart({ rows, active, onActive }: ChartProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const pointerDownRef = useRef(false);
  const [width, setWidth] = useState(880);
  const reducedMotion = useReducedMotion();
  const uid = useId().replace(/:/g, "");

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => {
      const next = Math.round(el.clientWidth);
      if (next > 0) setWidth(next);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const plottable = useMemo(
    () =>
      rows.filter((r) => {
        const c = rowCost(r);
        return Number.isFinite(c) && c > 0 && Number.isFinite(r.winRate);
      }),
    [rows],
  );

  const layout = useMemo(() => {
    if (plottable.length === 0) return null;
    const compact = width < 520;
    const height = compact ? 290 : 376;
    const pad = compact ? { top: 44, right: 18, bottom: 28, left: 36 } : { top: 48, right: 28, bottom: 32, left: 42 };
    const plotW = Math.max(120, width - pad.left - pad.right);
    const plotH = Math.max(100, height - pad.top - pad.bottom);

    const logs = plottable.map((r) => Math.log10(rowCost(r)));
    const rawMin = Math.min(...logs);
    const rawMax = Math.max(...logs);
    const rawSpan = rawMax - rawMin;
    let xMinLog: number;
    let xMaxLog: number;
    if (rawSpan < 0.6) {
      const mid = (rawMin + rawMax) / 2;
      xMinLog = mid - 0.5;
      xMaxLog = mid + 0.5;
    } else {
      xMinLog = rawMin - Math.max(0.18, rawSpan * 0.09);
      xMaxLog = rawMax + Math.max(0.24, rawSpan * 0.13);
    }

    const minWinRate = Math.min(...plottable.map((r) => r.winRate));
    const { yTop, yBottom, yTicks } = winRateAxis(minWinRate);
    const xTicks = logTicks(xMinLog, xMaxLog);

    const xOf = (cost: number) => pad.left + ((Math.log10(cost) - xMinLog) / (xMaxLog - xMinLog)) * plotW;
    // Standard Y-axis: higher win rate sits higher (smaller SVG y) so "up and left" is better & cheaper.
    const yOf = (rate: number) => pad.top + ((yTop - rate) / (yTop - yBottom)) * plotH;

    const guesserCounts = new Map<string, number>();
    const allFullNames: string[] = [];
    for (const r of plottable) {
      guesserCounts.set(r.guesser, (guesserCounts.get(r.guesser) ?? 0) + 1);
      allFullNames.push(modelName(r.guesser));
    }

    const { frontier, ids: frontierIds } = paretoFrontier(plottable);
    const headlineIds = headlineRowKeys(plottable, frontierIds);

    const points = plottable.map((row) => {
      const key = rowKey(row);
      const cost = rowCost(row);
      const winRate = row.winRate;
      const avgTurns = rowAvgTurns(row);
      const ci95 =
        typeof row.winRateCi95 === "number" && Number.isFinite(row.winRateCi95) && row.winRateCi95 > 0
          ? row.winRateCi95
          : null;
      const x = xOf(cost);
      const y = yOf(winRate);
      const t = (x - pad.left) / plotW;
      const frontierMember = frontierIds.has(key);
      const headline = headlineIds.has(key);
      const multiEffort = (guesserCounts.get(row.guesser) ?? 0) > 1;
      const waypoint = !headline && multiEffort;
      const fullName = modelName(row.guesser);
      const shortName = shortModelName(fullName, allFullNames);
      const effortShort = shortEffort(row.effort);
      const showEffortInLabel = effortShort !== "" && multiEffort;
      const label = waypoint ? effortShort : showEffortInLabel ? `${shortName} · ${effortShort}` : shortName;
      const sublabel = frontierMember ? `${Math.round(winRate * 100)}% · ${formatCost(cost)}` : undefined;
      return {
        key,
        row,
        cost,
        winRate,
        avgTurns,
        ci95,
        x,
        y,
        frontier: frontierMember,
        headline,
        waypoint,
        multiEffort,
        color: frontierMember ? mixFrontierColor(t) : "var(--muted)",
        fullName,
        shortName,
        effortShort,
        showEffortInLabel,
        label,
        sublabel,
        hitR: compact ? 13 : 16,
      };
    });

    // Shrink hit targets for tight neighbors so no point's hit zone covers an adjacent point's center.
    for (const pt of points) {
      let nearest = Infinity;
      for (const other of points) {
        if (other === pt) continue;
        const dist = Math.hypot(pt.x - other.x, pt.y - other.y);
        if (dist < nearest) nearest = dist;
      }
      if (Number.isFinite(nearest)) {
        pt.hitR = Math.max(1, Math.min(pt.hitR, nearest * 0.45));
      }
    }

    const frontierPts = frontier.map((r) => ({ x: xOf(rowCost(r)), y: yOf(r.winRate) }));
    const maxPointX = Math.max(...points.map((p) => p.x));
    const staircasePath = stepFrontierPath(frontierPts, maxPointX);
    const areaPath = stepFrontierAreaPath(frontierPts, pad.top + plotH, maxPointX);
    const frontierSegments = stepFrontierSegments(frontierPts, maxPointX);

    const pointByKey = new Map(points.map((p) => [p.key, p]));
    const trajectories = effortSeries(plottable)
      .map((s) => {
        const seriesPts = s.rows
          .map((r) => pointByKey.get(rowKey(r)))
          .filter((p): p is (typeof points)[number] => p != null);
        if (seriesPts.length < 2) return null;
        const geom = trajectoryPath(seriesPts, points);
        return {
          guesser: s.guesser,
          points: seriesPts,
          ...geom,
        };
      })
      .filter((t): t is NonNullable<typeof t> => t != null);

    const labelInputs: LabelInput[] = [];
    for (const p of points) {
      if (p.frontier) {
        labelInputs.push({
          id: p.key,
          label: p.label,
          sublabel: p.sublabel,
          x: p.x,
          y: p.y,
          frontier: true,
          priority: "frontier",
          required: true,
          fontSize: compact ? 10.5 : 11.5,
        });
      } else if (p.headline) {
        if (!compact) {
          labelInputs.push({
            id: p.key,
            label: p.label,
            x: p.x,
            y: p.y,
            frontier: false,
            priority: "headline",
            required: true,
            fontSize: 11,
          });
        }
      } else if (p.waypoint && p.effortShort) {
        labelInputs.push({
          id: p.key,
          label: p.effortShort,
          x: p.x,
          y: p.y,
          frontier: false,
          priority: "waypoint",
          required: false,
          fontSize: compact ? 9 : 9.8,
        });
      }
    }

    const labelBounds = { left: pad.left + 4, top: 8, right: width - pad.right + 4, bottom: pad.top + plotH - 2 };
    const labels = placeLabels(labelInputs, labelBounds, compact ? 10.5 : 11.5, points, {
      frontierSegments,
      avoidSegments: trajectories.flatMap((t) => t.avoidSegments),
      avoidBoxes: [{ left: 0, top: 0, right: 80, bottom: 20 }],
      labelPad: compact ? 4 : 5,
    });

    return {
      compact,
      width,
      height,
      pad,
      plotW,
      plotH,
      yTop,
      yBottom,
      xTicks,
      yTicks,
      xOf,
      yOf,
      points,
      staircasePath,
      areaPath,
      trajectories,
      labelBounds,
      labels,
    };
  }, [plottable, width]);

  if (!layout) return null;

  const {
    compact,
    height,
    pad,
    plotH,
    yTop,
    yBottom,
    xTicks,
    yTicks,
    xOf,
    yOf,
    points,
    staircasePath,
    areaPath,
    trajectories,
    labelBounds,
    labels,
  } = layout;
  const baselineY = pad.top + plotH;
  const activePoint = active ? points.find((p) => p.key === active) ?? null : null;
  const activeTrajectory = activePoint
    ? trajectories.find((t) => t.guesser === activePoint.row.guesser) ?? null
    : null;
  const siblingKeys = new Set(
    activeTrajectory ? activeTrajectory.points.filter((p) => p.key !== active).map((p) => p.key) : [],
  );

  // Draw waypoints first, non-frontier headlines second, frontier third, effort siblings fourth, active point on top.
  const orderedPoints = [...points].sort((a, b) => {
    const rank = (p: (typeof points)[number]) =>
      p.key === active ? 4 : siblingKeys.has(p.key) ? 3 : p.frontier ? 2 : p.headline ? 1 : 0;
    return rank(a) - rank(b);
  });

  const strokeGradId = `frontier-stroke-${uid}`;
  const fillGradId = `frontier-fill-${uid}`;
  const curveGlowId = `frontier-glow-${uid}`;
  const nodeGlowId = `node-glow-${uid}`;

  let activeWhisker: { yLo: number; yHi: number } | null = null;
  if (activePoint && activePoint.ci95 != null) {
    const hiRate = Math.min(yTop, activePoint.winRate + activePoint.ci95);
    const loRate = Math.max(yBottom, activePoint.winRate - activePoint.ci95);
    // yLo is the smaller SVG y (upper cap), yHi is the larger SVG y (lower cap).
    activeWhisker = { yLo: yOf(hiRate), yHi: yOf(loRate) };
  }

  let callout: { text: string; pillW: number; pillH: number; cx: number; cy: number } | null = null;
  if (activePoint) {
    const namePart = compact ? activePoint.shortName : activePoint.fullName;
    const effortPart = activePoint.row.effort ? ` (${activePoint.row.effort})` : "";
    const hasWins =
      typeof activePoint.row.wins === "number" &&
      typeof activePoint.row.games === "number" &&
      activePoint.row.games > 0;
    const winsPart = hasWins ? ` (${activePoint.row.wins}/${activePoint.row.games})` : "";
    const ciPart = !compact && activePoint.ci95 != null ? ` ±${Math.round(activePoint.ci95 * 100)}%` : "";
    const winPct = `${Math.round(activePoint.winRate * 100)}%`;
    const costStr = formatCost(activePoint.cost);
    const text = `${namePart}${effortPart} · ${winPct}${winsPart}${ciPart} · ${formatTurns(activePoint.avgTurns)} turns · ${costStr}`;
    const charW = compact ? 5.55 : 6.6;
    const pillH = compact ? 24 : 26;
    const pillW = Math.min(width - 8, Math.max(124, Math.round(text.length * charW + 22)));
    const minCx = pillW / 2 + 4;
    const maxCx = width - pillW / 2 - 4;
    const cx = Math.max(minCx, Math.min(maxCx, activePoint.x));

    const aboveY = activeWhisker ? Math.min(activePoint.y - 28, activeWhisker.yLo - 18) : activePoint.y - 28;
    const belowY = activeWhisker ? Math.max(activePoint.y + 28, activeWhisker.yHi + 18) : activePoint.y + 28;
    const aboveFits = aboveY - pillH / 2 >= 2;
    const belowFits = belowY + pillH / 2 <= height - 2;

    const overlappingSiblings = (candCy: number) => {
      if (!activeTrajectory) return [];
      const left = cx - pillW / 2 - 12;
      const right = cx + pillW / 2 + 12;
      const top = candCy - pillH / 2 - 14;
      const bottom = candCy + pillH / 2 + 14;
      return activeTrajectory.points.filter(
        (sib) => sib.key !== activePoint.key && sib.x >= left && sib.x <= right && sib.y >= top && sib.y <= bottom,
      );
    };

    let cy: number;
    if (aboveFits && belowFits) {
      cy = overlappingSiblings(belowY).length < overlappingSiblings(aboveY).length ? belowY : aboveY;
    } else if (aboveFits) {
      cy = aboveY;
    } else if (belowFits) {
      cy = belowY;
    } else {
      cy = activePoint.y - 28 - pillH / 2 < 2 ? activePoint.y + 28 : activePoint.y - 28;
    }

    // If the chosen placement still sits on top of a sibling effort dot, nudge below the lowest overlapped sibling when room allows.
    const hits = overlappingSiblings(cy);
    if (hits.length > 0) {
      const lowestSibY = Math.max(...hits.map((s) => s.y));
      const nudgedBelow = Math.max(cy, lowestSibY + pillH / 2 + 16);
      if (nudgedBelow + pillH / 2 <= height - 2 && overlappingSiblings(nudgedBelow).length < hits.length) {
        cy = nudgedBelow;
      }
    }
    callout = { text, pillW, pillH, cx, cy };
  }

  const siblingLabels: Map<string, PlacedLabel> =
    activeTrajectory && callout
      ? placeLabels(
          activeTrajectory.points
            .filter((p) => p.key !== active && p.row.effort != null)
            .map((p) => ({
              id: p.key,
              label: `${shortEffort(p.row.effort)}  `,
              x: p.x,
              y: p.y,
              frontier: true,
              priority: "frontier" as const,
              required: true,
            })),
          labelBounds,
          compact ? 11 : 11.5,
          activeTrajectory.points,
          {
            avoidSegments: activeTrajectory.avoidSegments,
            avoidBoxes: [
              {
                left: callout.cx - callout.pillW / 2 - 2,
                right: callout.cx + callout.pillW / 2 + 2,
                top: callout.cy - callout.pillH / 2 - 2,
                bottom: callout.cy + callout.pillH / 2 + 2,
              },
            ],
            labelPad: 6,
          },
        )
      : new Map();

  const siblingPills: Array<{ key: string; text: string; cx: number; cy: number; pillW: number; pillH: number; box: Rect }> = [];
  if (activeTrajectory && siblingLabels.size > 0) {
    for (const pt of activeTrajectory.points) {
      const placed = siblingLabels.get(pt.key);
      if (!placed || !pt.row.effort) continue;
      const text = shortEffort(pt.row.effort);
      const pillH = 17;
      const pillW = Math.max(28, Math.round(text.length * 6.2 + 12));
      const rawCx =
        placed.anchor === "start"
          ? placed.x + pillW / 2 - 2
          : placed.anchor === "end"
            ? placed.x - pillW / 2 + 2
            : placed.x;
      const cx = Math.max(pillW / 2 + 2, Math.min(width - pillW / 2 - 2, rawCx));
      const cy = Math.max(pillH / 2 + 2, Math.min(height - pillH / 2 - 2, placed.y - 3.5));
      siblingPills.push({
        key: pt.key,
        text,
        cx,
        cy,
        pillW,
        pillH,
        box: {
          left: cx - pillW / 2,
          right: cx + pillW / 2,
          top: cy - pillH / 2,
          bottom: cy + pillH / 2,
        },
      });
    }
  }

  // Hover overlays that may occlude resting labels (without moving them).
  const overlayBoxes: Rect[] = [];
  if (callout) {
    overlayBoxes.push({
      left: callout.cx - callout.pillW / 2,
      right: callout.cx + callout.pillW / 2,
      top: callout.cy - callout.pillH / 2,
      bottom: callout.cy + callout.pillH / 2,
    });
  }
  for (const pill of siblingPills) {
    overlayBoxes.push(pill.box);
  }

  const hasBaseTick = yTicks.includes(yBottom);

  return (
    <div className="panel frontier-panel">
      <div className="frontier-head">
        <div className="frontier-legends">
          <span className="frontier-legend">
            <span className="frontier-dot" aria-hidden="true" />
            Frontier
          </span>
          {trajectories.length > 0 && (
            <span className="frontier-legend effort-legend">
              <span className="effort-swatch" aria-hidden="true" />
              Effort path
            </span>
          )}
        </div>
        <span className="frontier-caption">Cost / game</span>
      </div>
      <div className="frontier-chart" ref={wrapRef}>
        <svg
          className="frontier-svg"
          viewBox={`0 0 ${width} ${height}`}
          width="100%"
          height={height}
          role="img"
          aria-label="Win rate versus guesser cost per game with step-function Pareto cost frontier"
          onClick={() => {
            pointerDownRef.current = false;
            onActive(null);
          }}
        >
          <defs>
            <linearGradient id={strokeGradId} x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="var(--accent)" />
              <stop offset="55%" stopColor="#b574ff" />
              <stop offset="100%" stopColor="var(--accent-2)" />
            </linearGradient>
            <linearGradient id={fillGradId} x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.18" />
              <stop offset="60%" stopColor="var(--accent-2)" stopOpacity="0.05" />
              <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
            </linearGradient>
            <filter id={curveGlowId} x="-15%" y="-30%" width="130%" height="160%">
              <feGaussianBlur stdDeviation="3.5" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
            <filter id={nodeGlowId} x="-120%" y="-120%" width="340%" height="340%">
              <feGaussianBlur stdDeviation="4" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          {/* Horizontal gridlines & Y-axis win rate ticks */}
          <g pointerEvents="none">
            <text x={2} y={12} textAnchor="start" className="frontier-axis-label">
              Win rate
            </text>
            {yTicks.map((tick) => {
              const y = yOf(tick);
              const isBase = tick === yBottom;
              return (
                <g key={tick}>
                  <line
                    x1={pad.left}
                    x2={width - pad.right}
                    y1={y}
                    y2={y}
                    className={isBase ? "frontier-grid base" : "frontier-grid"}
                  />
                  <text x={pad.left - 7} y={y + 3.5} textAnchor="end" className="frontier-tick">
                    {Math.round(tick * 100)}%
                  </text>
                </g>
              );
            })}
            {!hasBaseTick && (
              <line x1={pad.left} x2={width - pad.right} y1={baselineY} y2={baselineY} className="frontier-grid base" />
            )}

            {/* Log₁₀ X-axis ticks */}
            {xTicks.map((cost) => {
              const x = xOf(cost);
              return (
                <g key={cost}>
                  <line x1={x} x2={x} y1={baselineY} y2={baselineY + 4} className="frontier-grid base" />
                  <text x={x} y={baselineY + 18} textAnchor="middle" className="frontier-tick">
                    {formatAxisCost(cost)}
                  </text>
                </g>
              );
            })}
          </g>

          {/* Translucent tinted wash beneath the Pareto staircase */}
          {areaPath && (
            <motion.path
              d={areaPath}
              fill={`url(#${fillGradId})`}
              pointerEvents="none"
              initial={reducedMotion ? false : { opacity: 0 }}
              animate={{ opacity: activePoint && !activePoint.frontier ? 0.45 : 1 }}
              transition={{ duration: 0.4 }}
            />
          )}

          {/* Default same-model effort trajectories (quiet connectors with directional low -> high arrows) */}
          {trajectories.length > 0 && (
            <g pointerEvents="none">
              {trajectories.map((traj) => {
                if (activeTrajectory && traj.guesser === activeTrajectory.guesser) return null;
                const dimmed = activePoint !== null;
                return (
                  <g
                    key={traj.guesser}
                    className={`effort-trajectory-group${dimmed ? " is-dimmed" : ""}`}
                    data-effort-trajectory={traj.guesser}
                    data-active="false"
                  >
                    <path d={traj.path} className="effort-trajectory" />
                    {traj.segments
                      .filter((seg) => seg.length >= 14)
                      .map((seg, idx) => (
                        <path
                          key={idx}
                          d="M -2.8 -2.3 L 1.6 0 L -2.8 2.3"
                          className="effort-chevron rest"
                          transform={`translate(${seg.mid.x} ${seg.mid.y}) rotate(${seg.angleDeg})`}
                        />
                      ))}
                  </g>
                );
              })}
            </g>
          )}

          {/* Step-function Pareto staircase with subtle under-glow */}
          {staircasePath && (
            <g className="frontier-curve-group" pointerEvents="none" style={{ opacity: activePoint && !activePoint.frontier ? 0.42 : 1 }}>
              <motion.path
                d={staircasePath}
                fill="none"
                stroke={`url(#${strokeGradId})`}
                strokeWidth={5.5}
                strokeLinecap="round"
                strokeLinejoin="round"
                opacity={0.26}
                filter={`url(#${curveGlowId})`}
                initial={reducedMotion ? false : { pathLength: 0 }}
                animate={{ pathLength: 1 }}
                transition={{ duration: 0.7, ease: "easeOut" }}
              />
              <motion.path
                data-frontier-curve="true"
                d={staircasePath}
                fill="none"
                stroke={`url(#${strokeGradId})`}
                strokeWidth={2.5}
                strokeLinecap="round"
                strokeLinejoin="round"
                initial={reducedMotion ? false : { pathLength: 0 }}
                animate={{ pathLength: 1 }}
                transition={{ duration: 0.7, ease: "easeOut" }}
              />
            </g>
          )}

          {/* Active spotlight multi-effort trajectory (highlighted above staircase in accent color with directional chevrons) */}
          {activeTrajectory && (
            <g
              className="effort-trajectory-active-group"
              data-effort-trajectory={activeTrajectory.guesser}
              data-active="true"
              pointerEvents="none"
            >
              <path d={activeTrajectory.path} className="effort-trajectory is-active-glow" filter={`url(#${curveGlowId})`} />
              <path d={activeTrajectory.path} className="effort-trajectory is-active" />
              {activeTrajectory.segments
                .filter((seg) => seg.length >= 14)
                .map((seg, idx) => (
                  <path
                    key={idx}
                    d="M -3.4 -2.8 L 1.8 0 L -3.4 2.8"
                    className="effort-chevron"
                    transform={`translate(${seg.mid.x} ${seg.mid.y}) rotate(${seg.angleDeg})`}
                  />
                ))}
            </g>
          )}

          {/* Subtle dashed guide lines when a model is active */}
          {activePoint && (
            <g className="frontier-guides" pointerEvents="none">
              <line x1={activePoint.x} x2={activePoint.x} y1={activePoint.y} y2={baselineY} />
              <line x1={pad.left} x2={activePoint.x} y1={activePoint.y} y2={activePoint.y} />
            </g>
          )}

          {/* Hover-only 95% CI whisker for the active point */}
          {activePoint && activeWhisker && (
            <g
              className="frontier-ci"
              data-ci-whisker="true"
              pointerEvents="none"
              stroke={activePoint.frontier ? activePoint.color : "var(--accent-2)"}
            >
              <line x1={activePoint.x} x2={activePoint.x} y1={activeWhisker.yLo} y2={activeWhisker.yHi} />
              <line x1={activePoint.x - 4.5} x2={activePoint.x + 4.5} y1={activeWhisker.yLo} y2={activeWhisker.yLo} />
              <line x1={activePoint.x - 4.5} x2={activePoint.x + 4.5} y1={activeWhisker.yHi} y2={activeWhisker.yHi} />
            </g>
          )}

          {/* Direct resting labels (precomputed once per dataset/width; hover dims or hides occluded labels without moving them) */}
          <g pointerEvents="none">
            {points.map((pt) => {
              const isActive = pt.key === active;
              const isSibling = siblingKeys.has(pt.key);
              const dimmed = active !== null && !isActive && !isSibling;
              const placed = labels.get(pt.key);
              if (!placed || isActive || isSibling) return null;
              if (overlayBoxes.length > 0 && overlayBoxes.some((box) => rectsOverlap(placed.box, box, 2))) return null;
              const subDy = compact ? 12.5 : 13.5;

              return (
                <g key={pt.key} className={`frontier-label-group${dimmed ? " is-dimmed" : ""}`}>
                  {placed.leader && (
                    <line
                      x1={placed.leader.x1}
                      y1={placed.leader.y1}
                      x2={placed.leader.x2}
                      y2={placed.leader.y2}
                      className={pt.frontier ? "frontier-leader is-frontier" : "frontier-leader"}
                    />
                  )}
                  <text
                    x={placed.x}
                    y={placed.y}
                    textAnchor={placed.anchor}
                    className={
                      pt.frontier
                        ? "frontier-label is-frontier"
                        : pt.waypoint
                          ? "frontier-label waypoint-label"
                          : "frontier-label muted-label"
                    }
                    data-chart-label={pt.key}
                  >
                    {pt.waypoint ? (
                      pt.effortShort
                    ) : pt.showEffortInLabel ? (
                      <>
                        <tspan>{pt.shortName}</tspan>
                        <tspan className="frontier-label-effort">{` · ${pt.effortShort}`}</tspan>
                      </>
                    ) : (
                      pt.shortName
                    )}
                    {pt.sublabel && (
                      <tspan x={placed.x} dy={subDy} className="frontier-label-metric">
                        {pt.sublabel}
                      </tspan>
                    )}
                  </text>
                </g>
              );
            })}
          </g>

          {/* Interactive model nodes */}
          {orderedPoints.map((pt) => {
            const isActive = pt.key === active;
            const isSibling = siblingKeys.has(pt.key);
            const dimmed = active !== null && !isActive && !isSibling;
            const winPct = Math.round(pt.winRate * 100);
            const effortLabel = pt.row.effort ? ` (${pt.row.effort})` : "";
            const ciLabel = pt.ci95 != null ? ` ±${Math.round(pt.ci95 * 100)}%` : "";
            const aria = `${pt.fullName}${effortLabel}: ${winPct}% win rate${ciLabel}, ${formatTurns(pt.avgTurns)} average turns, ${formatCost(pt.cost)} per game${pt.frontier ? ", on cost frontier" : ""}`;
            const coreR = isActive
              ? pt.frontier
                ? 5.2
                : pt.waypoint
                  ? 4.6
                  : 5.2
              : isSibling
                ? pt.frontier
                  ? 4.6
                  : pt.waypoint
                    ? 4.0
                    : 4.5
                : pt.frontier
                  ? 4.2
                  : pt.waypoint
                    ? 3.3
                    : 4.0;
            const ringR = isActive ? 11 : isSibling ? 9.2 : pt.frontier ? 8.6 : 0;

            return (
              <g
                key={pt.key}
                className={`frontier-node${pt.frontier ? " is-frontier" : pt.waypoint ? " is-waypoint" : " is-dominated"}${isActive ? " is-active" : ""}${isSibling ? " is-sibling" : ""}${dimmed ? " is-dimmed" : ""}`}
                data-row-key={pt.key}
                data-frontier={pt.frontier ? "true" : "false"}
                data-waypoint={pt.waypoint ? "true" : "false"}
                data-sibling={isSibling ? "true" : "false"}
                role="button"
                tabIndex={0}
                aria-label={aria}
                onPointerDown={() => {
                  pointerDownRef.current = true;
                }}
                onPointerEnter={(e) => {
                  if (e.pointerType !== "touch") onActive(pt.key);
                }}
                onPointerLeave={(e) => {
                  if (e.pointerType !== "touch") onActive(null);
                }}
                onPointerCancel={() => {
                  pointerDownRef.current = false;
                }}
                onFocus={() => {
                  if (!pointerDownRef.current) onActive(pt.key);
                }}
                onBlur={() => {
                  if (!pointerDownRef.current) onActive(null);
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  pointerDownRef.current = false;
                  onActive(active === pt.key ? null : pt.key);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onActive(active === pt.key ? null : pt.key);
                  } else if (e.key === "Escape") {
                    onActive(null);
                  }
                }}
              >
                {/* Generous invisible hit area, capped below half nearest-neighbor distance */}
                <circle cx={pt.x} cy={pt.y} r={pt.hitR} fill="transparent" />

                {/* Active spotlight ambient aura */}
                {isActive && (
                  <circle
                    cx={pt.x}
                    cy={pt.y}
                    r={16}
                    pointerEvents="none"
                    fill={pt.frontier ? pt.color : "var(--accent-2)"}
                    fillOpacity={0.2}
                  />
                )}

                {/* Ringed marker outer halo for frontier points and active/sibling spotlight */}
                {ringR > 0 && (
                  <circle
                    cx={pt.x}
                    cy={pt.y}
                    r={ringR}
                    pointerEvents="none"
                    fill={pt.frontier ? "var(--bg)" : "none"}
                    fillOpacity={pt.frontier ? 0.65 : 0}
                    stroke={pt.frontier ? pt.color : isActive ? "var(--accent-2)" : "var(--accent)"}
                    strokeWidth={isActive ? 1.9 : pt.frontier ? 1.6 : 1.3}
                    strokeOpacity={isActive ? 0.95 : pt.frontier ? 0.88 : 0.72}
                    filter={pt.frontier || isActive ? `url(#${nodeGlowId})` : undefined}
                  />
                )}

                {/* Node core: frontier bright ringed dot, headline solid muted dot, effort waypoint hollow dot */}
                <circle
                  cx={pt.x}
                  cy={pt.y}
                  r={coreR}
                  pointerEvents="none"
                  fill={
                    pt.waypoint
                      ? "var(--bg)"
                      : pt.frontier
                        ? "var(--text)"
                        : isActive
                          ? "var(--text)"
                          : isSibling
                            ? "var(--accent-2)"
                            : "var(--muted)"
                  }
                  fillOpacity={pt.waypoint ? 1 : pt.frontier || isActive ? 1 : isSibling ? 0.92 : 0.82}
                  stroke={
                    pt.frontier
                      ? pt.color
                      : isActive
                        ? "var(--accent-2)"
                        : isSibling
                          ? "var(--accent-2)"
                          : pt.waypoint
                            ? "var(--muted)"
                            : "var(--bg)"
                  }
                  strokeWidth={pt.frontier ? 1.9 : isActive ? 2.1 : isSibling ? 1.8 : pt.waypoint ? 1.55 : 1.2}
                  strokeOpacity={pt.waypoint && !isActive && !isSibling ? 0.82 : 1}
                />
              </g>
            );
          })}

          {/* Compact effort badges on sibling points when hovering/focusing a multi-effort model */}
          {siblingPills.length > 0 && (
            <g pointerEvents="none">
              {siblingPills.map((pill) => (
                <g key={pill.key} className="effort-sibling-pill" data-sibling-label={pill.key}>
                  <rect
                    x={pill.cx - pill.pillW / 2}
                    y={pill.cy - pill.pillH / 2}
                    width={pill.pillW}
                    height={pill.pillH}
                    rx={pill.pillH / 2}
                    fill="rgba(14, 18, 44, 0.94)"
                    stroke="var(--accent)"
                    strokeWidth={1.1}
                  />
                  <text x={pill.cx} y={pill.cy + 3.5} textAnchor="middle" className="effort-sibling-text">
                    {pill.text}
                  </text>
                </g>
              ))}
            </g>
          )}

          {/* Floating callout pill for the active model */}
          {activePoint && callout && (
            <motion.g
              key={activePoint.key}
              className="frontier-callout"
              data-callout="true"
              pointerEvents="none"
              initial={reducedMotion ? false : { opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.14 }}
            >
              <rect
                x={callout.cx - callout.pillW / 2}
                y={callout.cy - callout.pillH / 2}
                width={callout.pillW}
                height={callout.pillH}
                rx={callout.pillH / 2}
                fill="rgba(16, 19, 46, 0.96)"
                stroke={activePoint.frontier ? activePoint.color : "var(--accent)"}
                strokeWidth={1.25}
              />
              <text x={callout.cx} y={callout.cy + 4} textAnchor="middle" className="frontier-callout-text">
                {callout.text}
              </text>
            </motion.g>
          )}
        </svg>
      </div>
    </div>
  );
}

const SORT_COLUMNS: readonly { key: SortKey; label: string }[] = [
  { key: "win", label: "Win %" },
  { key: "turns", label: "Turns" },
  { key: "cost", label: "Cost" },
];

export function Leaderboard({ initial, initialActive }: { initial?: Board | null; initialActive?: string | null }) {
  const [board, setBoard] = useState<Board | null | undefined>(initial);
  const [open, setOpen] = useState<string | null>(null);
  const [activeKey, setActiveKey] = useState<string | null>(initialActive ?? null);

  useEffect(() => {
    if (initial !== undefined) return;
    loadBoard().then(setBoard);
  }, [initial]);

  const [sort, setSort] = useState<TableSort>(DEFAULT_SORT);

  // Chart and rank numbers always use the default ranking; only the table order follows the chosen sort.
  const sortedRows = useMemo(() => (board ? [...board.rows].sort(compareRows(DEFAULT_SORT)) : []), [board]);
  const tableRows = useMemo(() => [...sortedRows].sort(compareRows(sort)), [sortedRows, sort]);
  const rankOf = useMemo(() => new Map(sortedRows.map((r, i) => [rowKey(r), i + 1])), [sortedRows]);
  const paretoIds = useMemo(() => paretoFrontier(sortedRows).ids, [sortedRows]);

  const multiEffortGuessers = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of sortedRows) counts.set(r.guesser, (counts.get(r.guesser) ?? 0) + 1);
    return new Set([...counts.entries()].filter(([, n]) => n > 1).map(([g]) => g));
  }, [sortedRows]);

  const activeGuesser = activeKey
    ? sortedRows.find((r) => rowKey(r) === activeKey)?.guesser ?? null
    : null;

  const empty = board === null || (board !== undefined && sortedRows.length === 0);
  const hasRows = board !== null && board !== undefined && sortedRows.length > 0;

  return (
    <div>
      <Back />
      <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
        <h1>Leaderboard</h1>
        {board?.run === "pilot" && <span className="tag">Pilot</span>}
      </div>
      {empty && <p className="muted">No results yet.</p>}
      {hasRows && (
        <>
          <CostFrontierChart rows={sortedRows} active={activeKey} onActive={setActiveKey} />
          <div className="board">
            <div className="row head" role="row">
              <div />
              <div role="columnheader">Model</div>
              <div className="hide-sm" />
              {SORT_COLUMNS.map(({ key: col, label }) => {
                const on = sort.key === col;
                return (
                  <div
                    key={col}
                    className="num"
                    role="columnheader"
                    aria-sort={on ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
                  >
                    <button
                      type="button"
                      className={on ? "sort-head on" : "sort-head"}
                      onClick={() => setSort((cur) => nextSort(cur, col))}
                    >
                      <span className="sort-arrow" aria-hidden="true">
                        {on ? (sort.dir === "asc" ? "↑" : "↓") : ""}
                      </span>
                      {label}
                    </button>
                  </div>
                );
              })}
            </div>
            {tableRows.map((r, i) => {
              const key = rowKey(r);
              const avgTurns = rowAvgTurns(r);
              const barPct = Math.max(0, Math.min(100, r.winRate * 100));
              const replays = board.replays.filter(
                (g) => g.guesser === r.guesser && (g.guesserEffort ?? undefined) === (r.effort ?? undefined),
              );
              const isActive = activeKey === key;
              const isSibling =
                !isActive && activeGuesser !== null && r.guesser === activeGuesser && multiEffortGuessers.has(r.guesser);
              const pareto = paretoIds.has(key);
              const rowClass = `row panel${pareto ? " pareto" : ""}${isActive ? " active" : isSibling ? " sibling" : ""}`;
              const counts = winCounts(r);
              const cells = (
                <>
                  <div className="rank">{rankOf.get(key)}</div>
                  <div className="model-cell">
                    <span className="model">{modelName(r.guesser)}</span>
                    {r.effort && <span className="effort-tag">{r.effort}</span>}
                    {pareto && <span className="pareto-badge">Pareto</span>}
                    <div className="maker">{r.guesser.split("/")[0]}</div>
                  </div>
                  <div className="bar hide-sm">
                    <motion.div initial={{ width: 0 }} animate={{ width: `${barPct}%` }} transition={{ delay: 0.3 + i * 0.06, duration: 0.8 }} />
                  </div>
                  <div className="num primary">
                    {Math.round(r.winRate * 100)}%{counts && <span className="win-count"> ({counts})</span>}
                  </div>
                  <div className="num secondary">{formatTurns(avgTurns)}</div>
                  <div className="num">{formatCost(rowCost(r))}</div>
                </>
              );
              const hoverHandlers = {
                onMouseEnter: () => setActiveKey(key),
                onMouseLeave: () => setActiveKey((cur) => (cur === key ? null : cur)),
              };
              return (
                <motion.div key={key} layout="position" initial={{ opacity: 0, x: -24 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: i * 0.06, layout: { delay: 0, duration: 0.3 } }}>
                  {replays.length > 0 ? (
                    <button
                      type="button"
                      className={rowClass}
                      data-row-key={key}
                      aria-expanded={open === key}
                      onClick={() => setOpen(open === key ? null : key)}
                      onFocus={() => setActiveKey(key)}
                      onBlur={() => setActiveKey((cur) => (cur === key ? null : cur))}
                      {...hoverHandlers}
                    >
                      {cells}
                    </button>
                  ) : (
                    <div
                      className={rowClass}
                      data-row-key={key}
                      onClick={() => setActiveKey((cur) => (cur === key ? null : key))}
                      {...hoverHandlers}
                    >
                      {cells}
                    </div>
                  )}
                  <AnimatePresence>
                    {replays.length > 0 && open === key && (
                      <motion.div className="games" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }}>
                        {replays.map((g) => (
                          <Link key={g.id} className="game-chip" href={`/replay/${board.season}/${board.run}/${g.id}`}>
                            <span className={g.outcome === "won" ? "w" : "l"}>{g.outcome === "won" ? "●" : "○"}</span>
                            {g.target.title}
                            <span className="muted">{g.turnsUsed}</span>
                          </Link>
                        ))}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </motion.div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
