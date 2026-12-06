import { createContext, Fragment, useContext, useEffect, useState, type ReactNode } from "react";
import type { Message } from "../../../src/engine/openrouter";
import { ANSWER_TEXT } from "../../../src/engine/rules";
import type { GameEvent, GameResult } from "../../../src/engine/types";
import {
  bashCommand,
  benchCitations,
  benchFacets,
  benchGameHref,
  benchGamesUrl,
  benchGameUrl,
  benchHref,
  benchResultGuesserKey,
  benchRowCost,
  benchRowGuesserKey,
  benchRunsUrl,
  benchTargetMeta,
  byCategory,
  exactMatch,
  hasAnswererTrace,
  hasBenchFilters,
  inProgress,
  isGameUuid,
  lineCount,
  load,
  marks,
  parseDebugRoute,
  prettyArgs,
  preview,
  resolveBenchRun,
  shape,
  splitReasonCitations,
  turnLabel,
  type BenchFacets,
  type BenchFilters,
  type BenchGamesResponse,
  type BenchQuery,
  type BenchRunSummary,
  type DebugGame,
  type FeedbackRow,
  type GameListing,
  type LiveGameListing,
  type Load,
  type Mark,
  type ThingListing,
} from "../lib/debug";
import { navigate } from "../lib/nav";
import { Link } from "../ui";

// For milind only: /api/debug/* is gated by Cloudflare Access JWT verification (src/auth/access.ts).
export function Debug({ path }: { path: string }) {
  const r = parseDebugRoute(path);
  if (r.view === "bench") return <BenchPage query={r.query} />;
  if (r.view === "benchGame") return <BenchGamePage key={`${r.season}/${r.run}/${r.id}`} season={r.season} run={r.run} id={r.id} query={r.query} />;
  if (r.view === "game") return <GamePage key={r.id} id={r.id} />;
  return <ListPage />;
}

function DebugNav({ active }: { active: "site" | "bench" }) {
  return (
    <nav className="dbg-nav" aria-label="Debug views">
      <Link href="/debug" className={active === "site" ? "on" : undefined} aria-current={active === "site" ? "page" : undefined}>
        Site
      </Link>
      <Link href="/debug/bench" className={active === "bench" ? "on" : undefined} aria-current={active === "bench" ? "page" : undefined}>
        Bench
      </Link>
    </nav>
  );
}

function useLoad<T>(url: string | null, reload = 0): Load<T> {
  const [s, set] = useState<Load<T>>({ kind: "loading" });
  useEffect(() => {
    if (!url) return;
    let live = true;
    set({ kind: "loading" });
    load<T>(url).then((r) => live && set(r));
    return () => {
      live = false;
    };
  }, [url, reload]);
  return s;
}

// Everything but "ok" renders here, so no game data shows unless the API allowed it.
function Gate<T>({ s, children }: { s: Load<T>; children: (data: T) => ReactNode }) {
  if (s.kind === "ok") return <>{children(s.data)}</>;
  if (s.kind === "loading") return <p className="muted">Loading…</p>;
  if (s.kind === "restricted")
    return (
      <div className="dbg-gate">
        <p>Access restricted.</p>
        {s.reload && (
          <a className="btn small" href={location.pathname}>
            Reload
          </a>
        )}
      </div>
    );
  return <p className="muted">Failed ({s.status || "network"}).</p>;
}

const when = (iso: string) => iso.slice(0, 16).replace("T", " ");
const cost = (usd: number) => `$${usd.toFixed(4)}`;
const pct = (x: number | null) => (x === null ? "–" : `${Math.round(x * 100)}%`);
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

function ListPage() {
  const [q, setQ] = useState("");
  const [search, setSearch] = useState<string | null>(null);
  const [thing, setThing] = useState<string | null>(null);
  const [liveReload, setLiveReload] = useState(0);
  const live = useLoad<{ games: LiveGameListing[] }>("/api/debug/live", liveReload);
  const things = useLoad<{ things: ThingListing[] }>("/api/debug/things");
  const reports = useLoad<{ feedback: FeedbackRow[] }>("/api/debug/feedback");
  const found = useLoad<{ games: GameListing[] }>(search === null ? null : `/api/debug/games?q=${encodeURIComponent(search)}&limit=200`);

  useEffect(() => {
    if (found.kind === "ok" && search) {
      const hit = exactMatch(search, found.data.games);
      if (hit) navigate(`/debug/${hit.id}`);
    }
  }, [found, search]);

  if (things.kind !== "ok") return <Gate s={things}>{() => null}</Gate>;

  return (
    <div className="dbg">
      <DebugNav active="site" />
      <form
        className="dbg-search"
        onSubmit={(e) => {
          e.preventDefault();
          const trimmed = q.trim();
          if (isGameUuid(trimmed)) {
            navigate(`/debug/${trimmed}`);
            return;
          }
          setThing(null);
          setSearch(trimmed);
        }}
      >
        <input className="dbg-input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Game id or title" aria-label="Game id or title" />
        <button className="btn small">Search</button>
      </form>

      {search !== null && (
        <section>
          <h3>{search ? `“${search}”` : "Latest"}</h3>
          <Gate s={found}>{(d) => <GameList games={d.games} />}</Gate>
        </section>
      )}

      <section>
        <div className="dbg-head">
          <h3>In progress</h3>
          <button type="button" className="dbg-refresh" onClick={() => setLiveReload((n) => n + 1)}>
            Refresh
          </button>
        </div>
        <Gate s={live}>{(d) => <LiveGameList games={inProgress(d.games)} />}</Gate>
      </section>

      <section>
        <h3>Things</h3>
        {byCategory(things.data.things).map(([cat, list]) => (
          <div key={cat} className="dbg-cat">
            <div className="dbg-cat-name muted">{cat}</div>
            <div className="dbg-things">
              {list.map((t) => (
                <button key={t.title} className={`dbg-thing${thing === t.title ? " on" : ""}`} onClick={() => setThing(thing === t.title ? null : t.title)}>
                  {t.title} <span className="muted">{t.games}</span>
                </button>
              ))}
            </div>
            {thing && list.some((t) => t.title === thing) && <ThingGames title={thing} />}
          </div>
        ))}
        {!things.data.things.length && <p className="muted">No games yet.</p>}
      </section>

      <section>
        <h3>Reports</h3>
        <Gate s={reports}>
          {(d) => (d.feedback.length ? <Reports rows={d.feedback} linked /> : <p className="muted">None.</p>)}
        </Gate>
      </section>
    </div>
  );
}

function ThingGames({ title }: { title: string }) {
  const s = useLoad<{ games: GameListing[] }>(`/api/debug/games?q=${encodeURIComponent(title)}&limit=200`);
  return <Gate s={s}>{(d) => <GameList games={d.games.filter((g) => g.title === title)} />}</Gate>;
}

function LiveGameList({ games }: { games: LiveGameListing[] }) {
  if (!games.length) return <p className="muted">None.</p>;
  return (
    <ul className="dbg-games">
      {games.map((g) => {
        const badge = g.status === "done" && g.outcome ? g.outcome : g.status;
        return (
          <li key={g.id}>
            <Link href={`/debug/${g.id}`}>
              <span className={`dbg-outcome ${badge}`}>{badge}</span>{" "}
              <b>{g.title ?? `(${g.category})`}</b>{" "}
              <span className="muted">
                · {g.guesser} vs {g.answerer}
                {g.turns_used !== undefined ? ` · ${g.turns_used} turns` : ""}
                {g.cost_usd !== undefined ? ` · ${cost(g.cost_usd)}` : ""} · started {when(g.startedAt)}
              </span>
              {g.reason && <div className="dbg-reason">{g.reason}</div>}
              <div className="dbg-id muted">{g.id}</div>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function GameList({ games }: { games: GameListing[] }) {
  if (!games.length) return <p className="muted">No games.</p>;
  return (
    <ul className="dbg-games">
      {games.map((g) => (
        <li key={g.id}>
          <Link href={`/debug/${g.id}`}>
            <span className={`dbg-outcome ${g.outcome}`}>{g.outcome}</span> <b>{g.title}</b> <span className="muted">· {g.guesser} vs {g.answerer} · {g.turns_used} turns · {cost(g.cost_usd)} · {when(g.finished_at)}</span>
            <div className="dbg-id muted">{g.id}</div>
          </Link>
        </li>
      ))}
    </ul>
  );
}

interface Snapshot {
  title?: string;
  turn?: { turn: number; question: string; answer: string };
}

function Reports({ rows, linked }: { rows: FeedbackRow[]; linked?: boolean }) {
  return (
    <ul className="dbg-reports">
      {rows.map((r) => {
        let snap: Snapshot = {};
        try {
          snap = JSON.parse(r.snapshot_json) as Snapshot;
        } catch {}
        const head = (
          <>
            <span className="muted">{when(r.created_at)}</span> {linked && <b>{snap.title ?? r.game_id}</b>}{" "}
            {snap.turn ? <span className="muted">· Turn {snap.turn.turn}: {snap.turn.question} → {snap.turn.answer}</span> : <span className="muted">· whole game</span>}
          </>
        );
        return (
          <li key={r.id}>
            {linked ? <Link href={`/debug/${r.game_id}`}>{head}</Link> : head}
            <div className="dbg-report-text">{r.text}</div>
          </li>
        );
      })}
    </ul>
  );
}

// Expand all / collapse all: every Fold follows the latest broadcast, then is free again.
const FoldAll = createContext<{ open: boolean; v: number }>({ open: false, v: 0 });

function Fold({
  label,
  collapsedPreview,
  children,
  start = false,
  className = "",
}: {
  label: ReactNode;
  collapsedPreview?: ReactNode;
  children: ReactNode;
  start?: boolean;
  className?: string;
}) {
  const all = useContext(FoldAll);
  const [open, setOpen] = useState(all.v ? all.open : start);
  useEffect(() => {
    if (all.v) setOpen(all.open);
  }, [all]);
  return (
    <div className={`dbg-fold ${className}${open ? " is-open" : ""}`}>
      <button type="button" className="dbg-fold-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="dbg-caret" aria-hidden="true">
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
            <path d="M3 1.75L7.25 5L3 8.25" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
        <span className="dbg-fold-head-main">
          <span className="dbg-fold-label">{label}</span>
          {!open && collapsedPreview && <span className="dbg-fold-preview">{collapsedPreview}</span>}
        </span>
      </button>
      {open && <div className="dbg-fold-body">{children}</div>}
    </div>
  );
}

function GamePage({ id }: { id: string }) {
  const [reload, setReload] = useState(0);
  const s = useLoad<DebugGame>(`/api/debug/games/${encodeURIComponent(id)}`, reload);
  const reports = useLoad<{ feedback: FeedbackRow[] }>(`/api/debug/feedback?game=${encodeURIComponent(id)}`);
  const [tab, setTab] = useState<"guesser" | "answerer">("guesser");
  const [all, setAll] = useState({ open: false, v: 0 });

  return (
    <div className="dbg">
      <div className="dbg-head">
        <Link className="quiet dbg-back" href="/debug">
          ← All games
        </Link>
        {s.kind === "ok" && s.data.live && (
          <button type="button" className="dbg-refresh" onClick={() => setReload((n) => n + 1)}>
            Refresh
          </button>
        )}
      </div>
      <Gate s={s}>
        {(g) => {
          const t = shape(g);
          const r = g.result;
          const wiki = `https://en.wikipedia.org/w/index.php?title=${encodeURIComponent(g.game.target_title.replace(/ /g, "_"))}&oldid=${g.game.target_revid}`;
          const badge = g.live && g.status && g.status !== "done" ? g.status : (g.game.outcome ?? g.status ?? "live");
          const timestamp = g.game.finished_at ? when(g.game.finished_at) : `started ${when(g.startedAt ?? r.startedAt)}`;
          return (
            <>
              <div className="dbg-summary">
                <a href={wiki} target="_blank" rel="noreferrer">
                  <b>{g.game.target_title}</b> ↗
                </a>{" "}
                <span className="muted">({g.game.category})</span> · {g.game.guesser} vs {g.game.answerer} · <span className={`dbg-outcome ${badge}`}>{badge}</span>
                {g.live && g.status === "done" ? " (unarchived)" : ""}
                {r.forfeitBy ? ` by ${r.forfeitBy}` : ""} · {g.game.turns_used} turns · {cost(g.game.cost_usd)} · {g.game.app_version} · {timestamp}
                {r.reason && <div className="dbg-reason">{r.reason}</div>}
                <div className="dbg-id muted">
                  {g.game.id} · <Link href={`/game/${g.game.id}`}>Watch view</Link>
                </div>
              </div>

              {reports.kind === "ok" && reports.data.feedback.length > 0 && (
                <section>
                  <h3>Reports</h3>
                  <Reports rows={reports.data.feedback} />
                </section>
              )}

              {t.rebuilt && <p className="dbg-note">{g.live ? "Live snapshot: transcript rebuilt from events." : "Older game: raw transcript wasn't kept."}</p>}

              <div className="dbg-bar">
                <div className="dbg-tabs" role="tablist">
                  {(["guesser", "answerer"] as const).map((k) => (
                    <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
                      {k === "guesser" ? "Guesser" : "Answerer"}
                    </button>
                  ))}
                </div>
                <div className="dbg-all">
                  <button onClick={() => setAll({ open: true, v: all.v + 1 })}>Expand all</button>
                  <button onClick={() => setAll({ open: false, v: all.v + 1 })}>Collapse all</button>
                </div>
              </div>

              <FoldAll.Provider value={all}>
                {tab === "guesser" ? (
                  <Messages messages={t.guesser} />
                ) : (
                  <>
                    {t.answerer.system && (
                      <Fold label={<b>System prompt</b>} className="dbg-system">
                        <pre>{t.answerer.system}</pre>
                      </Fold>
                    )}
                    {t.answerer.turns.map((turn, i) => (
                      <div key={i} className="dbg-turn">
                        <div className="dbg-turn-head">{turnLabel(turn)}</div>
                        <Messages messages={turn.messages} />
                      </div>
                    ))}
                    {!t.answerer.turns.length && <p className="muted">No answers.</p>}
                  </>
                )}
              </FoldAll.Provider>
            </>
          );
        }}
      </Gate>
    </div>
  );
}

const MARK_TEXT: Record<Mark, string> = { rejected: "rejected", correction: "correction", nudge: "nudge" };

function Messages({ messages }: { messages: Message[] }) {
  if (!messages.length) return <p className="muted">No messages yet.</p>;
  const m = marks(messages);
  const names = new Map<string, string>();
  for (const msg of messages) if (msg.role === "assistant") for (const c of msg.tool_calls ?? []) names.set(c.id, c.function.name);
  return (
    <div className="dbg-msgs">
      {messages.map((msg, i) => (
        <MessageView key={i} msg={msg} mark={m[i] ?? null} toolName={msg.role === "tool" ? names.get(msg.tool_call_id) : undefined} />
      ))}
    </div>
  );
}

// Reasoning text, or the readable parts of reasoning_details when that's all a provider sent.
function reasoningOf(msg: Extract<Message, { role: "assistant" }>): string {
  if (msg.reasoning) return msg.reasoning;
  return (msg.reasoning_details ?? [])
    .map((d) => {
      const o = d as { text?: unknown; summary?: unknown };
      return typeof o.text === "string" ? o.text : typeof o.summary === "string" ? o.summary : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

function MessageView({ msg, mark, toolName }: { msg: Message; mark: Mark | null; toolName?: string }) {
  const tag = mark && <span className={`dbg-mark ${mark}`}>{MARK_TEXT[mark]}</span>;
  const cls = `dbg-msg ${msg.role}${mark ? ` marked ${mark}` : ""}`;
  if (msg.role === "system")
    return (
      <div className={cls}>
        <Fold label={<b>System prompt</b>} className="dbg-system">
          <pre>{msg.content}</pre>
        </Fold>
      </div>
    );
  if (msg.role === "user")
    return (
      <div className={cls}>
        <div className="dbg-role">user {tag}</div>
        <pre>{msg.content}</pre>
      </div>
    );
  if (msg.role === "tool")
    return (
      <div className={cls}>
        <Fold
          label={
            <>
              <span className="dbg-role">{toolName ?? "tool"} output</span> <span className="muted">· {lineCount(msg.content)} {lineCount(msg.content) === 1 ? "line" : "lines"}</span> {tag}
            </>
          }
        >
          <pre className="mono">{msg.content}</pre>
        </Fold>
      </div>
    );
  if (msg.role !== "assistant") return null;
  const reasoning = reasoningOf(msg);
  return (
    <div className={cls}>
      <div className="dbg-role">assistant {tag}</div>
      {reasoning && (
        <Fold
          className="dbg-reasoning"
          label={
            <>
              <span className="dbg-role">reasoning</span> <span className="muted">{preview(reasoning)}</span>
            </>
          }
        >
          <pre>{reasoning}</pre>
        </Fold>
      )}
      {msg.content && <pre>{msg.content}</pre>}
      {msg.tool_calls?.map((c) => {
        const bash = bashCommand(c.function.name, c.function.arguments);
        return (
          <div key={c.id} className="dbg-call">
            <div className="dbg-call-name">→ {c.function.name}</div>
            <pre className="mono">{bash ?? prettyArgs(c.function.arguments)}</pre>
          </div>
        );
      })}
    </div>
  );
}

const BENCH_OUTCOMES = ["won", "lost", "forfeit", "error"] as const;

function withActiveFacets(base: BenchFacets, active: BenchFilters): BenchFacets {
  const guessers = active.guesser && !base.guessers.includes(active.guesser) ? [...base.guessers, active.guesser].sort() : base.guessers;
  const targets =
    active.target && !base.targets.some((t) => t.id === active.target)
      ? [...base.targets, { id: active.target, title: active.target, category: "", tier: null }].sort((a, b) => a.title.localeCompare(b.title))
      : base.targets;
  const categories = active.category && !base.categories.includes(active.category) ? [...base.categories, active.category].sort() : base.categories;
  const tiers = active.tier && !base.tiers.includes(active.tier) ? [...base.tiers, active.tier] : base.tiers;
  return { guessers, targets, categories, tiers };
}

function BenchPage({ query }: { query: BenchQuery }) {
  const runs = useLoad<{ runs: BenchRunSummary[] }>(benchRunsUrl());
  const selected = runs.kind === "ok" ? resolveBenchRun(runs.data.runs, query) : null;
  const filters: BenchFilters = {
    guesser: query.guesser,
    target: query.target,
    outcome: query.outcome,
    category: query.category,
    tier: query.tier,
  };
  const filtered = hasBenchFilters(filters);
  const gamesUrl = selected ? benchGamesUrl(selected.season, selected.run, filters) : null;
  const games = useLoad<BenchGamesResponse>(gamesUrl);
  const runKey = selected ? `${selected.season}\0${selected.run}` : null;
  const [facetsByRun, setFacetsByRun] = useState<Record<string, BenchFacets>>({});

  useEffect(() => {
    if (!runKey || filtered || games.kind !== "ok") return;
    setFacetsByRun((prev) => ({ ...prev, [runKey]: benchFacets(games.data.games) }));
  }, [runKey, filtered, games]);

  useEffect(() => {
    if (!selected || !runKey || !filtered || facetsByRun[runKey]) return;
    let live = true;
    load<BenchGamesResponse>(benchGamesUrl(selected.season, selected.run)).then((r) => {
      if (live && r.kind === "ok") {
        setFacetsByRun((prev) => ({ ...prev, [runKey]: benchFacets(r.data.games) }));
      }
    });
    return () => {
      live = false;
    };
  }, [selected?.season, selected?.run, runKey, filtered, facetsByRun]);

  const cached = runKey ? facetsByRun[runKey] : undefined;
  const facets = cached ? withActiveFacets(cached, filters) : undefined;
  return <BenchListView runs={runs} games={games} query={query} facets={facets} />;
}

export function BenchListView({
  runs,
  games,
  query,
  facets,
  onNavigate = navigate,
}: {
  runs: Load<{ runs: BenchRunSummary[] }>;
  games: Load<BenchGamesResponse>;
  query: BenchQuery;
  facets?: BenchFacets;
  onNavigate?: (to: string) => void;
}) {
  if (runs.kind !== "ok") return <Gate s={runs}>{() => null}</Gate>;
  if (!runs.data.runs.length) {
    return (
      <div className="dbg">
        <DebugNav active="bench" />
        <p className="muted">No benchmark runs uploaded yet.</p>
      </div>
    );
  }

  const selected = resolveBenchRun(runs.data.runs, query)!;
  const filters: BenchFilters = {
    guesser: query.guesser,
    target: query.target,
    outcome: query.outcome,
    category: query.category,
    tier: query.tier,
  };
  const filtered = hasBenchFilters(filters);
  const opts = facets ?? (games.kind === "ok" ? benchFacets(games.data.games, filters) : benchFacets([], filters));

  const setFilter = (patch: Partial<BenchFilters>) => {
    onNavigate(benchHref({ season: selected.season, run: selected.run, ...filters, ...patch }));
  };

  const selectRun = (val: string) => {
    const sep = val.indexOf("\0");
    if (sep === -1) return;
    onNavigate(benchHref({ season: val.slice(0, sep), run: val.slice(sep + 1) }));
  };

  return (
    <div className="dbg">
      <DebugNav active="bench" />

      <div className="dbg-bench-filters">
        <label className="dbg-field">
          <span>Run</span>
          <select className="dbg-select" aria-label="Run" value={`${selected.season}\0${selected.run}`} onChange={(e) => selectRun(e.target.value)}>
            {runs.data.runs.map((r) => (
              <option key={`${r.season}\0${r.run}`} value={`${r.season}\0${r.run}`}>
                {r.season} / {r.run} ({r.games})
              </option>
            ))}
          </select>
        </label>

        <label className="dbg-field">
          <span>Guesser</span>
          <select className="dbg-select" aria-label="Guesser" value={filters.guesser ?? ""} onChange={(e) => setFilter({ guesser: e.target.value || undefined })}>
            <option value="">All</option>
            {opts.guessers.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
        </label>

        <label className="dbg-field">
          <span>Target</span>
          <select className="dbg-select" aria-label="Target" value={filters.target ?? ""} onChange={(e) => setFilter({ target: e.target.value || undefined })}>
            <option value="">All</option>
            {opts.targets.map((t) => {
              const meta = benchTargetMeta(t.category, t.tier);
              return (
                <option key={t.id} value={t.id}>
                  {t.title}
                  {meta ? ` (${meta})` : ""}
                </option>
              );
            })}
          </select>
        </label>

        <label className="dbg-field">
          <span>Outcome</span>
          <select className="dbg-select" aria-label="Outcome" value={filters.outcome ?? ""} onChange={(e) => setFilter({ outcome: e.target.value || undefined })}>
            <option value="">All</option>
            {BENCH_OUTCOMES.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        </label>

        {opts.categories.length > 0 && (
          <label className="dbg-field">
            <span>Category</span>
            <select
              className="dbg-select"
              aria-label="Category"
              value={filters.category ?? ""}
              onChange={(e) => setFilter({ category: e.target.value || undefined })}
            >
              <option value="">All</option>
              {opts.categories.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
        )}

        {opts.tiers.length > 0 && (
          <label className="dbg-field">
            <span>Tier</span>
            <select className="dbg-select" aria-label="Tier" value={filters.tier ?? ""} onChange={(e) => setFilter({ tier: e.target.value || undefined })}>
              <option value="">All</option>
              {opts.tiers.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
        )}

        {filtered && (
          <Link className="btn small dbg-bench-clear" href={benchHref({ season: selected.season, run: selected.run })}>
            Clear
          </Link>
        )}
      </div>

      <Gate s={games}>
        {(d) => (
          <>
            <p className="dbg-bench-count muted">
              {filtered ? `${d.games.length} of ${selected.games} games` : `${d.games.length} ${d.games.length === 1 ? "game" : "games"}`}
            </p>
            {!d.games.length ? (
              <p className="muted">{filtered ? "No matching games." : "No games in this run."}</p>
            ) : (
              <>
                <div className="dbg-bench-cols">
                  <section>
                    <h3>Win rate by guesser</h3>
                    <div className="dbg-table-wrap">
                      <table className="dbg-table">
                        <thead>
                          <tr>
                            <th>Guesser</th>
                            <th className="n">Games</th>
                            <th className="n">Won</th>
                            <th className="n">Win</th>
                            <th className="n">Turns</th>
                            <th className="n">Forfeit</th>
                            <th className="n">Error</th>
                            <th className="n">$/game</th>
                          </tr>
                        </thead>
                        <tbody>
                          {d.summary.guessers.map((r) => (
                            <tr key={r.key} className={filters.guesser === r.key ? "on" : undefined}>
                              <td>
                                <Link
                                  href={benchHref({
                                    season: selected.season,
                                    run: selected.run,
                                    ...filters,
                                    guesser: filters.guesser === r.key ? undefined : r.key,
                                  })}
                                >
                                  {r.key}
                                </Link>
                              </td>
                              <td className="n">{r.games}</td>
                              <td className="n">{r.wins}</td>
                              <td className="n">{r.games ? pct(r.winRate) : "–"}</td>
                              <td className="n">{r.games ? r.avgTurns.toFixed(1) : "–"}</td>
                              <td className="n">{r.forfeits}</td>
                              <td className="n">{r.errors}</td>
                              <td className="n">{r.games ? cost(r.costPerGame) : "–"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </section>

                  <section>
                    <h3>Solve rate by target</h3>
                    <div className="dbg-table-wrap">
                      <table className="dbg-table">
                        <thead>
                          <tr>
                            <th>Target</th>
                            <th className="n">Games</th>
                            <th className="n">Solved</th>
                            <th className="n">Rate</th>
                          </tr>
                        </thead>
                        <tbody>
                          {d.summary.targets.map((r) => (
                            <tr key={r.id} className={filters.target === r.id ? "on" : undefined}>
                              <td>
                                <Link
                                  href={benchHref({
                                    season: selected.season,
                                    run: selected.run,
                                    ...filters,
                                    target: filters.target === r.id ? undefined : r.id,
                                  })}
                                >
                                  {r.title}
                                </Link>
                              </td>
                              <td className="n">{r.games}</td>
                              <td className="n">{r.wins}</td>
                              <td className="n">{pct(r.rate)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </section>
                </div>

                <section>
                  <h3>Games</h3>
                  <div className="dbg-table-wrap">
                    <table className="dbg-table">
                      <thead>
                        <tr>
                          <th>Target</th>
                          <th>Guesser</th>
                          <th>Outcome</th>
                          <th className="n">Turns</th>
                          <th className="n">Cost</th>
                          <th className="n">Time</th>
                        </tr>
                      </thead>
                      <tbody>
                        {d.games.map((g) => {
                          const meta = benchTargetMeta(g.target_category, g.target_tier);
                          return (
                            <tr key={g.id}>
                              <td>
                                <Link href={benchGameHref(selected.season, selected.run, g.id, filters)}>
                                  <b>{g.target_title}</b>
                                </Link>
                                {meta && <span className="muted"> {meta}</span>}
                              </td>
                              <td>{benchRowGuesserKey(g)}</td>
                              <td>
                                <span className={`dbg-outcome ${g.outcome}`}>{g.outcome}</span>
                              </td>
                              <td className="n">{g.turns_used}</td>
                              <td className="n">{cost(benchRowCost(g))}</td>
                              <td className="n">{secs(g.duration_ms)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </section>
              </>
            )}
          </>
        )}
      </Gate>
    </div>
  );
}

function BenchGamePage({ season, run, id, query }: { season: string; run: string; id: string; query: BenchFilters }) {
  const s = useLoad<GameResult>(benchGameUrl(season, run, id));
  return <BenchGameView season={season} run={run} query={query} game={s} />;
}

export function BenchGameView({
  season,
  run,
  query = {},
  game,
  defaultOpen = false,
}: {
  season: string;
  run: string;
  query?: BenchFilters;
  game: Load<GameResult>;
  defaultOpen?: boolean;
}) {
  const [all, setAll] = useState({ open: defaultOpen, v: defaultOpen ? 1 : 0 });
  return (
    <div className="dbg">
      <div className="dbg-head">
        <Link className="quiet dbg-back" href={benchHref({ season, run, ...query })}>
          ← {season} / {run}
        </Link>
      </div>
      <Gate s={game}>
        {(g) => {
          const sides = (["guesser", "answerer", "judge"] as const).map((side) => ({ side, u: g.usage[side] }));
          const totals = sides.reduce(
            (acc, { u }) => ({
              calls: acc.calls + u.calls,
              promptTokens: acc.promptTokens + u.promptTokens,
              cachedTokens: acc.cachedTokens + u.cachedTokens,
              completionTokens: acc.completionTokens + u.completionTokens,
              cost: acc.cost + u.cost,
            }),
            { calls: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, cost: 0 },
          );
          const wiki = g.target.revid
            ? `https://en.wikipedia.org/w/index.php?title=${encodeURIComponent(g.target.title.replace(/ /g, "_"))}&oldid=${g.target.revid}`
            : null;
          return (
            <>
              <div className="dbg-summary">
                {wiki ? (
                  <a href={wiki} target="_blank" rel="noreferrer">
                    <b>{g.target.title}</b> ↗
                  </a>
                ) : (
                  <b>{g.target.title}</b>
                )}{" "}
                <span className="muted">({g.target.category})</span> · {benchResultGuesserKey(g)} vs {g.answerer} ·{" "}
                <span className={`dbg-outcome ${g.outcome}`}>{g.outcome}</span>
                {g.forfeitBy ? ` by ${g.forfeitBy}` : ""} · {g.turnsUsed} turns · {cost(totals.cost)} · {secs(g.durationMs)} · category{" "}
                {g.revealCategory ? "shown" : "hidden"}
                {g.startedAt ? ` · ${when(g.startedAt)}` : ""}
                {g.reason && <div className="dbg-reason">{g.reason}</div>}
                <div className="dbg-id muted">{g.id}</div>
              </div>

              <div className="dbg-table-wrap">
                <table className="dbg-table">
                  <thead>
                    <tr>
                      <th>Side</th>
                      <th className="n">Calls</th>
                      <th className="n">Prompt</th>
                      <th className="n">Cached</th>
                      <th className="n">Output</th>
                      <th className="n">Cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sides.map(({ side, u }) => (
                      <tr key={side}>
                        <td>{side}</td>
                        <td className="n">{u.calls}</td>
                        <td className="n">{u.promptTokens.toLocaleString("en-US")}</td>
                        <td className="n">{u.cachedTokens.toLocaleString("en-US")}</td>
                        <td className="n">{u.completionTokens.toLocaleString("en-US")}</td>
                        <td className="n">{cost(u.cost)}</td>
                      </tr>
                    ))}
                    <tr className="dbg-table-total">
                      <td>
                        <b>total</b>
                      </td>
                      <td className="n">
                        <b>{totals.calls}</b>
                      </td>
                      <td className="n">
                        <b>{totals.promptTokens.toLocaleString("en-US")}</b>
                      </td>
                      <td className="n">
                        <b>{totals.cachedTokens.toLocaleString("en-US")}</b>
                      </td>
                      <td className="n">
                        <b>{totals.completionTokens.toLocaleString("en-US")}</b>
                      </td>
                      <td className="n">
                        <b>{cost(totals.cost)}</b>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>

              <div className="dbg-bar">
                <div className="dbg-bar-title">
                  Transcript <span className="muted">· {g.events.length} {g.events.length === 1 ? "event" : "events"}</span>
                </div>
                <div className="dbg-all">
                  <button type="button" onClick={() => setAll({ open: true, v: all.v + 1 })}>
                    Expand all
                  </button>
                  <button type="button" onClick={() => setAll({ open: false, v: all.v + 1 })}>
                    Collapse all
                  </button>
                </div>
              </div>

              <FoldAll.Provider value={all}>
                {g.events.length ? (
                  <div className="dbg-bench-events">
                    {g.events.map((e, i) => (
                      <BenchEventView key={i} event={e} />
                    ))}
                  </div>
                ) : (
                  <p className="muted">No events.</p>
                )}
              </FoldAll.Provider>
            </>
          );
        }}
      </Gate>
    </div>
  );
}

function BenchEventView({ event: e }: { event: GameEvent }) {
  if (e.type === "nudge") {
    return (
      <div className="dbg-bench-turn nudge">
        <div className="dbg-bench-nudge">
          <span className="dbg-bench-t" aria-hidden="true" />
          <div className="dbg-bench-nudge-body">
            <div className="dbg-bench-nudge-head">
              <span className="dbg-bench-chip warn-maybe">Nudged</span>
              <span className="dbg-bench-nudge-meta">Guesser replied without a tool call</span>
            </div>
            <div className="dbg-bench-nudge-text">{e.text}</div>
          </div>
        </div>
      </div>
    );
  }

  const guesserThoughts = e.guesserReasoning ? (
    <Fold
      className="dbg-bench-fold dbg-bench-thoughts"
      label={<span className="dbg-bench-fold-title">Guesser thoughts</span>}
      collapsedPreview={preview(e.guesserReasoning, 220)}
    >
      <pre className="dbg-bench-prose">{e.guesserReasoning}</pre>
    </Fold>
  ) : null;

  if (e.type === "guess") {
    const jev = e.method === "jev" ? `Jev${e.probability !== undefined ? ` p=${e.probability.toFixed(2)}` : ""}` : "alias match";
    return (
      <div className={`dbg-bench-turn guess${e.correct ? " is-correct" : ""}`}>
        {guesserThoughts}
        <div className="dbg-bench-main">
          <span className="dbg-bench-t">T{e.turn}</span>
          <div className="dbg-bench-flow">
            <span className="dbg-bench-action">{e.guess}</span>
            <span className="dbg-bench-verdict">
              <span className="dbg-bench-chip kind-guess">Guess</span>
              <span className={`dbg-ans ${e.correct ? "correct" : "wrong"}`}>{e.correct ? "Correct" : "Wrong"}</span>
              <span className="dbg-bench-jev">{jev}</span>
            </span>
          </div>
        </div>
      </div>
    );
  }

  const reason = e.reason || e.note;
  const citations = benchCitations(e.cited, e.citedUnseen);
  const unseenCount = citations.filter((c) => c.unseen).length;
  const showTrace = hasAnswererTrace(e);
  const hasSteps = e.commands.length > 0 || e.rejectedReplies.length > 0;
  const reasonParts = reason ? splitReasonCitations(reason, e.citedUnseen) : [];

  const answererTrace = showTrace ? (
    <Fold
      className="dbg-bench-fold dbg-bench-trace"
      label={
        <>
          <span className="dbg-bench-fold-title">Answerer trace</span>
          {e.commands.length > 0 && (
            <span className="dbg-bench-chip">
              {e.commands.length} {e.commands.length === 1 ? "cmd" : "cmds"}
            </span>
          )}
          {e.rejectedReplies.length > 0 && <span className="dbg-bench-chip warn-no">{e.rejectedReplies.length} rejected</span>}
          {unseenCount > 0 && <span className="dbg-bench-chip warn-maybe">{unseenCount} unread</span>}
        </>
      }
      collapsedPreview={reason ? preview(reason, 220) : undefined}
    >
      <div className="dbg-trace-steps">
        {e.commands.length > 0 && (
          <div className="dbg-trace-group">
            <div className="dbg-trace-label">Tool calls</div>
            <div className="dbg-msgs">
              {e.commands.map((c, j) => (
                <div key={j} className="dbg-call dbg-bench-cmd">
                  <div className="dbg-call-name">$ {c.command}</div>
                  <pre className="mono">{c.output}</pre>
                </div>
              ))}
            </div>
          </div>
        )}
        {e.rejectedReplies.length > 0 && (
          <div className="dbg-trace-group">
            <div className="dbg-trace-label">Rejected</div>
            <div className="dbg-msgs">
              {e.rejectedReplies.map((r, j) => (
                <div key={j} className="dbg-msg marked rejected">
                  <pre>{r}</pre>
                </div>
              ))}
            </div>
          </div>
        )}
        {(reason || citations.length > 0) && (
          <div className="dbg-trace-group">
            {hasSteps && <div className="dbg-trace-label">Explanation</div>}
            {reason && (
              <p className="dbg-bench-reason">
                {reasonParts.map((part, j) =>
                  part.cite ? (
                    <span key={j} className={part.cite === "unseen" ? "dbg-inline-cite unseen" : "dbg-inline-cite"}>
                      {part.text}
                    </span>
                  ) : (
                    <Fragment key={j}>{part.text}</Fragment>
                  ),
                )}
              </p>
            )}
            {citations.length > 0 && (
              <div className="dbg-bench-cite">
                Cited{" "}
                {citations.map((c, j) => (
                  <Fragment key={c.line}>
                    {j > 0 ? ", " : ""}
                    {c.unseen ? <span className="dbg-cite-unseen">L{c.line} (not read)</span> : `L${c.line}`}
                  </Fragment>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </Fold>
  ) : null;

  return (
    <div className="dbg-bench-turn question">
      {guesserThoughts}
      <div className="dbg-bench-main">
        <span className="dbg-bench-t">T{e.turn}</span>
        <div className="dbg-bench-flow">
          <span className="dbg-bench-action">{e.question}</span>
          <span className="dbg-bench-verdict">
            <span className={`dbg-ans ${e.answer}`}>{ANSWER_TEXT[e.answer] ?? e.answer}</span>
          </span>
        </div>
      </div>
      {answererTrace}
    </div>
  );
}
