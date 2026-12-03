import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { LeaderboardRow } from "../../../src/engine/scoring";
import { modelName } from "../lib/clients";
import {
  formatAxisCost,
  formatCost,
  logTicks,
  monotoneAreaPath,
  monotoneCurvePath,
  paretoFrontier,
  placeLabels,
  rowCost,
  shortModelName,
} from "../lib/frontier";
import { Back, Link } from "../ui";

export interface Replay {
  id: string;
  guesser: string;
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
  onActive: (guesser: string | null) => void;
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
        return Number.isFinite(c) && c > 0;
      }),
    [rows],
  );

  const layout = useMemo(() => {
    if (plottable.length === 0) return null;
    const compact = width < 520;
    const height = compact ? 188 : 220;
    const pad = compact ? { top: 14, right: 14, bottom: 26, left: 36 } : { top: 16, right: 24, bottom: 28, left: 42 };
    const plotW = Math.max(120, width - pad.left - pad.right);
    const plotH = Math.max(80, height - pad.top - pad.bottom);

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
      xMinLog = rawMin - Math.max(0.22, rawSpan * 0.13);
      xMaxLog = rawMax + Math.max(0.26, rawSpan * 0.15);
    }

    const minWin = Math.min(...plottable.map((r) => r.winRate));
    const yMin = minWin >= 0.25 ? 0.25 : 0;
    const yMax = 1;
    const yTicks = yMin === 0.25 ? [0.25, 0.5, 0.75, 1] : [0, 0.25, 0.5, 0.75, 1];
    const xTicks = logTicks(xMinLog, xMaxLog);

    const xOf = (cost: number) => pad.left + ((Math.log10(cost) - xMinLog) / (xMaxLog - xMinLog)) * plotW;
    const yOf = (winRate: number) => pad.top + (1 - (winRate - yMin) / (yMax - yMin)) * plotH;

    const { frontier, ids: frontierIds } = paretoFrontier(plottable);
    const points = plottable.map((row) => {
      const cost = rowCost(row);
      const x = xOf(cost);
      const y = yOf(row.winRate);
      const t = (x - pad.left) / plotW;
      const frontierMember = frontierIds.has(row.guesser);
      return {
        row,
        cost,
        x,
        y,
        frontier: frontierMember,
        color: frontierMember ? mixFrontierColor(t) : "#9a9cc4",
        fullName: modelName(row.guesser),
        label: compact ? shortModelName(modelName(row.guesser)) : modelName(row.guesser),
        hitR: compact ? 12 : 16,
      };
    });

    // Shrink hit targets for tight neighbors so no point's hit zone covers an adjacent point.
    for (const pt of points) {
      let nearest = Infinity;
      for (const other of points) {
        if (other === pt) continue;
        const dist = Math.hypot(pt.x - other.x, pt.y - other.y);
        if (dist < nearest) nearest = dist;
      }
      if (Number.isFinite(nearest)) {
        pt.hitR = Math.max(4, Math.min(pt.hitR, nearest * 0.45));
      }
    }

    const frontierPts = frontier.map((r) => ({ x: xOf(rowCost(r)), y: yOf(r.winRate) }));
    const curvePath = frontierPts.length >= 2 ? monotoneCurvePath(frontierPts) : "";
    const areaPath = frontierPts.length >= 2 ? monotoneAreaPath(frontierPts, pad.top + plotH) : "";

    const labelCandidates = compact ? points.filter((p) => p.frontier) : points;
    const labels = placeLabels(
      labelCandidates.map((p) => ({ id: p.row.guesser, label: p.label, x: p.x, y: p.y, frontier: p.frontier })),
      { left: pad.left + 2, top: pad.top - 2, right: width - pad.right + 4, bottom: pad.top + plotH - 2 },
      compact ? 10.5 : 11.5,
      points,
    );

    return { compact, width, height, pad, plotW, plotH, xTicks, yTicks, xOf, yOf, points, curvePath, areaPath, labels };
  }, [plottable, width]);

  if (!layout) return null;

  const { compact, height, pad, plotW, plotH, xTicks, yTicks, xOf, yOf, points, curvePath, areaPath, labels } = layout;
  const baselineY = pad.top + plotH;
  const activePoint = active ? points.find((p) => p.row.guesser === active) ?? null : null;

  // Draw dominated first, frontier second, and active point on top so its glow & hit area stay unobstructed.
  const orderedPoints = [...points].sort((a, b) => {
    const aAct = a.row.guesser === active ? 2 : a.frontier ? 1 : 0;
    const bAct = b.row.guesser === active ? 2 : b.frontier ? 1 : 0;
    return aAct - bAct;
  });

  const strokeGradId = `frontier-stroke-${uid}`;
  const fillGradId = `frontier-fill-${uid}`;
  const curveGlowId = `frontier-glow-${uid}`;
  const nodeGlowId = `node-glow-${uid}`;

  let callout: { text: string; pillW: number; pillH: number; cx: number; cy: number } | null = null;
  if (activePoint) {
    const winPct = `${Math.round(activePoint.row.winRate * 100)}%`;
    const costStr = formatCost(activePoint.cost);
    const text = `${activePoint.fullName} · ${winPct} · ${costStr}`;
    const charW = compact ? 6.4 : 6.9;
    const pillH = compact ? 24 : 26;
    const pillW = Math.min(plotW, Math.max(118, Math.round(text.length * charW + 24)));
    const aboveY = activePoint.y - 28;
    const cy = aboveY - pillH / 2 < 2 ? activePoint.y + 28 : aboveY;
    const minCx = pad.left + pillW / 2;
    const maxCx = width - pad.right - pillW / 2;
    const cx = Math.max(minCx, Math.min(maxCx, activePoint.x));
    callout = { text, pillW, pillH, cx, cy };
  }

  return (
    <div className="panel frontier-panel">
      <div className="frontier-head">
        <span className="frontier-legend">
          <span className="frontier-dot" aria-hidden="true" />
          Frontier
        </span>
        <span className="frontier-caption">Cost / game</span>
      </div>
      <div className="frontier-chart" ref={wrapRef}>
        <svg
          className="frontier-svg"
          viewBox={`0 0 ${width} ${height}`}
          width="100%"
          height={height}
          role="img"
          aria-label="Win rate versus guesser cost per game with Pareto cost frontier"
          onClick={() => {
            pointerDownRef.current = false;
            onActive(null);
          }}
        >
          <defs>
            <linearGradient id={strokeGradId} x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#7c6cff" />
              <stop offset="52%" stopColor="#b574ff" />
              <stop offset="100%" stopColor="#ff8bd0" />
            </linearGradient>
            <linearGradient id={fillGradId} x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="#7c6cff" stopOpacity="0.22" />
              <stop offset="58%" stopColor="#ff8bd0" stopOpacity="0.06" />
              <stop offset="100%" stopColor="#7c6cff" stopOpacity="0" />
            </linearGradient>
            <filter id={curveGlowId} x="-15%" y="-30%" width="130%" height="160%">
              <feGaussianBlur stdDeviation="4" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
            <filter id={nodeGlowId} x="-120%" y="-120%" width="340%" height="340%">
              <feGaussianBlur stdDeviation="4.5" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          {/* Horizontal gridlines & Y-axis labels */}
          <g pointerEvents="none">
            {yTicks.map((tick) => {
              const y = yOf(tick);
              const isBase = tick === yTicks[0];
              return (
                <g key={tick}>
                  <line
                    x1={pad.left}
                    x2={width - pad.right}
                    y1={y}
                    y2={y}
                    className={isBase ? "frontier-grid base" : "frontier-grid"}
                  />
                  <text x={pad.left - 8} y={y + 3.5} textAnchor="end" className="frontier-tick">
                    {Math.round(tick * 100)}%
                  </text>
                </g>
              );
            })}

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

          {/* Translucent wash beneath the frontier curve */}
          {areaPath && (
            <motion.path
              d={areaPath}
              fill={`url(#${fillGradId})`}
              pointerEvents="none"
              initial={reducedMotion ? false : { opacity: 0 }}
              animate={{ opacity: activePoint && !activePoint.frontier ? 0.5 : 1 }}
              transition={{ duration: 0.45 }}
            />
          )}

          {/* Soft glow underlay + crisp monotone frontier curve */}
          {curvePath && (
            <g className="frontier-curve-group" pointerEvents="none" style={{ opacity: activePoint && !activePoint.frontier ? 0.52 : 1 }}>
              <motion.path
                d={curvePath}
                fill="none"
                stroke={`url(#${strokeGradId})`}
                strokeWidth={5.5}
                strokeLinecap="round"
                opacity={0.3}
                filter={`url(#${curveGlowId})`}
                initial={reducedMotion ? false : { pathLength: 0 }}
                animate={{ pathLength: 1 }}
                transition={{ duration: 0.85, ease: "easeOut" }}
              />
              <motion.path
                data-frontier-curve="true"
                d={curvePath}
                fill="none"
                stroke={`url(#${strokeGradId})`}
                strokeWidth={2.5}
                strokeLinecap="round"
                strokeLinejoin="round"
                initial={reducedMotion ? false : { pathLength: 0 }}
                animate={{ pathLength: 1 }}
                transition={{ duration: 0.85, ease: "easeOut" }}
              />
            </g>
          )}

          {/* Subtle dashed guide lines when a model is active */}
          {activePoint && (
            <g className="frontier-guides" pointerEvents="none">
              <line x1={activePoint.x} x2={activePoint.x} y1={activePoint.y} y2={baselineY} />
              <line x1={pad.left} x2={activePoint.x} y1={activePoint.y} y2={activePoint.y} />
            </g>
          )}

          {/* Direct resting model labels (kept separate so node hit boxes center strictly on each dot) */}
          <g pointerEvents="none">
            {orderedPoints.map((pt) => {
              const isActive = pt.row.guesser === active;
              const dimmed = active !== null && !isActive;
              const placed = labels.get(pt.row.guesser);
              if (!placed || isActive) return null;
              return (
                <text
                  key={pt.row.guesser}
                  x={placed.x}
                  y={placed.y}
                  textAnchor={placed.anchor}
                  className={`frontier-label${pt.frontier ? "" : " muted-label"}${dimmed ? " is-dimmed" : ""}`}
                >
                  {pt.label}
                </text>
              );
            })}
          </g>

          {/* Interactive model nodes */}
          {orderedPoints.map((pt) => {
            const isActive = pt.row.guesser === active;
            const dimmed = active !== null && !isActive;
            const winPct = Math.round(pt.row.winRate * 100);
            const aria = `${pt.fullName}: ${winPct}% win rate, ${formatCost(pt.cost)} per game${pt.frontier ? ", on cost frontier" : ""}`;
            const coreR = isActive ? (pt.frontier ? 6.2 : 5.4) : pt.frontier ? 4.6 : 3.8;
            const haloR = isActive ? 15 : pt.frontier ? 9.5 : 0;

            return (
              <g
                key={pt.row.guesser}
                className={`frontier-node${pt.frontier ? " is-frontier" : " is-dominated"}${isActive ? " is-active" : ""}${dimmed ? " is-dimmed" : ""}`}
                data-guesser={pt.row.guesser}
                data-frontier={pt.frontier ? "true" : "false"}
                role="button"
                tabIndex={0}
                aria-label={aria}
                onPointerDown={() => {
                  pointerDownRef.current = true;
                }}
                onPointerEnter={(e) => {
                  if (e.pointerType !== "touch") onActive(pt.row.guesser);
                }}
                onPointerLeave={(e) => {
                  if (e.pointerType !== "touch") onActive(null);
                }}
                onPointerCancel={() => {
                  pointerDownRef.current = false;
                }}
                onFocus={() => {
                  if (!pointerDownRef.current) onActive(pt.row.guesser);
                }}
                onBlur={() => {
                  if (!pointerDownRef.current) onActive(null);
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  pointerDownRef.current = false;
                  onActive(active === pt.row.guesser ? null : pt.row.guesser);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onActive(active === pt.row.guesser ? null : pt.row.guesser);
                  } else if (e.key === "Escape") {
                    onActive(null);
                  }
                }}
              >
                {/* Generous invisible hit area, capped below half nearest-neighbor distance */}
                <circle cx={pt.x} cy={pt.y} r={pt.hitR} fill="transparent" />

                {/* Glowing aura halo (visual only; never steals pointer hits from neighbors) */}
                {haloR > 0 && (
                  <circle
                    cx={pt.x}
                    cy={pt.y}
                    r={haloR}
                    pointerEvents="none"
                    fill={isActive && !pt.frontier ? "rgba(243, 241, 255, 0.22)" : pt.color}
                    fillOpacity={isActive ? 0.26 : 0.16}
                    stroke={isActive ? (pt.frontier ? pt.color : "rgba(243, 241, 255, 0.6)") : "none"}
                    strokeWidth={isActive ? 1.2 : 0}
                    strokeOpacity={0.7}
                  />
                )}

                {/* Node core */}
                <circle
                  cx={pt.x}
                  cy={pt.y}
                  r={coreR}
                  fill={
                    pt.frontier
                      ? "#ffffff"
                      : isActive
                        ? "#f3f1ff"
                        : "rgba(154, 156, 196, 0.34)"
                  }
                  stroke={
                    pt.frontier
                      ? pt.color
                      : isActive
                        ? "#c9c2ff"
                        : "rgba(243, 241, 255, 0.45)"
                  }
                  strokeWidth={pt.frontier ? 2.2 : isActive ? 2 : 1.3}
                  filter={isActive || pt.frontier ? `url(#${nodeGlowId})` : undefined}
                />
              </g>
            );
          })}

          {/* Floating callout pill for the active model */}
          {activePoint && callout && (
            <motion.g
              key={activePoint.row.guesser}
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
                fill="rgba(16, 19, 46, 0.94)"
                stroke={activePoint.frontier ? activePoint.color : "rgba(243, 241, 255, 0.4)"}
                strokeWidth={1.2}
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

export function Leaderboard({ initial }: { initial?: Board | null }) {
  const [board, setBoard] = useState<Board | null | undefined>(initial);
  const [open, setOpen] = useState<string | null>(null);
  const [activeGuesser, setActiveGuesser] = useState<string | null>(null);

  useEffect(() => {
    if (initial !== undefined) return;
    loadBoard().then(setBoard);
  }, [initial]);

  const empty = board === null || (board !== undefined && board.rows.length === 0);
  const hasRows = board !== null && board !== undefined && board.rows.length > 0;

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
          <CostFrontierChart rows={board.rows} active={activeGuesser} onActive={setActiveGuesser} />
          <div className="board">
            <div className="row head">
              <div />
              <div>Model</div>
              <div className="hide-sm">Win rate</div>
              <div className="num">Win</div>
              <div className="num">Cost</div>
            </div>
            {board.rows.map((r, i) => {
              const replays = board.replays.filter((g) => g.guesser === r.guesser);
              const isActive = activeGuesser === r.guesser;
              const rowClass = isActive ? "row panel active" : "row panel";
              const cells = (
                <>
                  <div className="rank">{i + 1}</div>
                  <div className="model-cell">
                    <div className="model">{modelName(r.guesser)}</div>
                    <div className="maker">{r.guesser.split("/")[0]}</div>
                  </div>
                  <div className="bar hide-sm">
                    <motion.div initial={{ width: 0 }} animate={{ width: `${r.winRate * 100}%` }} transition={{ delay: 0.3 + i * 0.06, duration: 0.8 }} />
                  </div>
                  <div className="num">{Math.round(r.winRate * 100)}%</div>
                  <div className="num">{formatCost(rowCost(r))}</div>
                </>
              );
              const hoverHandlers = {
                onMouseEnter: () => setActiveGuesser(r.guesser),
                onMouseLeave: () => setActiveGuesser((cur) => (cur === r.guesser ? null : cur)),
              };
              return (
                <motion.div key={r.guesser} initial={{ opacity: 0, x: -24 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: i * 0.06 }}>
                  {replays.length > 0 ? (
                    <button
                      type="button"
                      className={rowClass}
                      data-guesser={r.guesser}
                      aria-expanded={open === r.guesser}
                      onClick={() => setOpen(open === r.guesser ? null : r.guesser)}
                      onFocus={() => setActiveGuesser(r.guesser)}
                      onBlur={() => setActiveGuesser((cur) => (cur === r.guesser ? null : cur))}
                      {...hoverHandlers}
                    >
                      {cells}
                    </button>
                  ) : (
                    <div className={rowClass} data-guesser={r.guesser} {...hoverHandlers}>
                      {cells}
                    </div>
                  )}
                  <AnimatePresence>
                    {replays.length > 0 && open === r.guesser && (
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
