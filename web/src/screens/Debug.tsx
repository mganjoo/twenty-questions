import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { Message } from "../../../src/engine/openrouter";
import {
  bashCommand,
  byCategory,
  exactMatch,
  inProgress,
  isGameUuid,
  lineCount,
  load,
  marks,
  prettyArgs,
  preview,
  shape,
  turnLabel,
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
  return path ? <GamePage key={path} id={decodeURIComponent(path)} /> : <ListPage />;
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

function Fold({ label, children, start = false, className = "" }: { label: ReactNode; children: ReactNode; start?: boolean; className?: string }) {
  const all = useContext(FoldAll);
  const [open, setOpen] = useState(start);
  useEffect(() => {
    if (all.v) setOpen(all.open);
  }, [all]);
  return (
    <div className={`dbg-fold ${className}`}>
      <button className="dbg-fold-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="dbg-caret">{open ? "▾" : "▸"}</span> {label}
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
