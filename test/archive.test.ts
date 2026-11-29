import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { JevClient } from "../src/engine/jev";
import { ModelError } from "../src/engine/openrouter";
import { emptyUsage } from "../src/engine/types";
import { handleApi } from "../src/relay/handler";
import { Caps } from "../src/relay/caps";
import { D1Archive, type GameRow, type SqlDb, type SqlStatement } from "../src/server/archive";
import { type GameConfig, GameRun } from "../src/server/runner";
import { MemoryStore, ScriptedClient, reply, toolCall } from "./helpers";

// D1's prepare/bind/run/batch over Node's built-in SQLite.
class LocalD1 implements SqlDb {
  readonly sqlite = new DatabaseSync(":memory:");
  fail = false;
  prepare(sql: string): SqlStatement {
    const db = this;
    const stmt = (values: unknown[]): SqlStatement => ({
      bind: (...v) => stmt(v),
      async run() {
        if (db.fail) throw new Error("D1_ERROR: database unavailable");
        return db.sqlite.prepare(sql).run(...(values as never[]));
      },
      async first<T>() {
        if (db.fail) throw new Error("D1_ERROR: database unavailable");
        return (db.sqlite.prepare(sql).get(...(values as never[])) ?? null) as T | null;
      },
    });
    return stmt([]);
  }
  async batch(statements: SqlStatement[]) {
    for (const s of statements) await s.run();
  }
  rows(): GameRow[] {
    return this.sqlite.prepare("SELECT * FROM games").all() as unknown as GameRow[];
  }
}

const jev: JevClient = {
  async decide(_s, questions) {
    const answers = Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "noul" as const, noul: 0.01 }]));
    return { answers, usage: { ...emptyUsage(), calls: 1, cost: 0.0001 } };
  },
};

const VISITOR = "203.0.113.7";
const config: GameConfig = {
  id: "g1",
  title: "Eiffel Tower",
  revid: 42,
  category: "building or monument",
  redirects: ["Tour Eiffel"],
  article: "# Eiffel Tower\n\nA wrought-iron tower in Paris.\n",
  revealCategory: false,
  guesser: "google/gemini-4-hydrogen",
  answerer: "google/gemini-3.8-flash",
  payer: { kind: "free", visitor: VISITOR },
};

const ask = (q: string) => reply(null, [toolCall("ask_question", { question: q })]);
const guess = (g: string) => reply(null, [toolCall("make_guess", { guess: g })]);
const yes = () => reply("Yes\nIt's in Paris [L3].");

async function play(script: ConstructorParameters<typeof ScriptedClient>[0], opts: { c?: GameConfig; db?: LocalD1; calls?: number } = {}) {
  const db = opts.db ?? new LocalD1();
  const run = new GameRun(new MemoryStore(), new D1Archive(db, "abc1234"));
  await run.init(opts.c ?? config);
  await run.run(() => ({ chat: new ScriptedClient(script), jev, callsPerSide: opts.calls ?? 45 }));
  return { db, run };
}

describe("saving finished games", () => {
  it("writes one full row when a game is won", async () => {
    const { db, run } = await play([ask("Is it in Europe?"), yes(), guess("the Eiffel Tower")]);
    const rows = db.rows();
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect({ ...row, finished_at: undefined, result_json: undefined, cost_usd: undefined }).toEqual({
      id: "g1",
      finished_at: undefined,
      target_title: "Eiffel Tower",
      target_revid: 42,
      category: "building or monument",
      guesser: config.guesser,
      answerer: config.answerer,
      reveal_category: 0,
      outcome: "won",
      turns_used: 2,
      cost_usd: undefined,
      free: 1,
      app_version: "abc1234",
      result_json: undefined,
    });
    expect(Date.parse(row.finished_at)).not.toBeNaN();
    expect(row.cost_usd).toBeCloseTo(0.0031);
    expect(JSON.parse(row.result_json)).toEqual(await run.result());
  });

  it("writes a row for a lost game", async () => {
    const { db } = await play(Array.from({ length: 20 }, () => guess("Big Ben")));
    expect(db.rows().map((r) => [r.outcome, r.turns_used])).toEqual([["lost", 20]]);
  });

  it("writes a row for a forfeit", async () => {
    const { db } = await play([
      () => {
        throw new ModelError("refused");
      },
    ]);
    expect(db.rows().map((r) => r.outcome)).toEqual(["forfeit"]);
  });

  it("writes a row for an error", async () => {
    const { db } = await play([ask("Q1?"), yes()], { calls: 0 });
    expect(db.rows().map((r) => r.outcome)).toEqual(["error"]);
  });

  it("writes a row for an error when a game was cut off midway", async () => {
    const db = new LocalD1();
    const store = new MemoryStore();
    await new GameRun(store).init(config);
    await store.put("status", "running");
    await new GameRun(store, new D1Archive(db, "v")).run(() => null);
    expect(db.rows().map((r) => [r.outcome, JSON.parse(r.result_json).reason])).toEqual([["error", "interrupted"]]);
  });

  it("marks games on the player's own key as not free", async () => {
    const { db } = await play([guess("Eiffel Tower")], { c: { ...config, payer: { kind: "user", owner: "owner-hash" } } });
    expect(db.rows().map((r) => r.free)).toEqual([0]);
    expect(JSON.stringify(db.rows())).not.toContain("owner-hash");
  });

  it("stores nothing that identifies the player", async () => {
    const { db } = await play([ask("Is it in Europe?"), yes(), guess("the Eiffel Tower")]);
    const all = JSON.stringify(db.rows());
    expect(all).not.toContain(VISITOR);
    expect(all).not.toMatch(/visitor|owner|payer|sk-or/);
    const cols = db.sqlite.prepare("SELECT name FROM pragma_table_info('games')").all().map((c) => c.name);
    expect(cols).not.toEqual(expect.arrayContaining([expect.stringMatching(/ip|visitor|key|agent|cookie/)]));
  });

  it("still shows the viewer the result when the save fails", async () => {
    const db = new LocalD1();
    db.fail = true;
    const errors: unknown[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void errors.push(a);
    try {
      const { run } = await play([ask("Is it in Europe?"), yes(), guess("the Eiffel Tower")], { db });
      expect(await run.result()).toMatchObject({ outcome: "won", turnsUsed: 2 });
      const text = await (await run.stream(-1))!.text();
      expect(text).toContain('"type":"result"');
    } finally {
      console.error = orig;
    }
    expect(errors).toHaveLength(1);
  });

  it("saves a game once even if it's finished twice", async () => {
    const db = new LocalD1();
    const archive = new D1Archive(db, "v");
    const { run } = await play([guess("Eiffel Tower")], { db });
    await archive.save(config, (await run.result())!);
    expect(db.rows()).toHaveLength(1);
  });
});

describe("stats for a thing", () => {
  async function seeded(rows: Array<[title: string, outcome: string]>) {
    const db = new LocalD1();
    const archive = new D1Archive(db, "v");
    await archive.stats("warm-up"); // creates the table
    const insert = db.sqlite.prepare(
      "INSERT INTO games VALUES (?, '2026-11-29T00:00:00Z', ?, 1, 'city', 'g', 'a', 0, ?, 20, 0, 1, 'v', '{}')",
    );
    rows.forEach(([title, outcome], i) => insert.run(`id${i}`, title, outcome));
    return archive;
  }

  it("counts won and lost games, and lost ones as stumped", async () => {
    const archive = await seeded([
      ["Paris", "won"],
      ["Paris", "won"],
      ["Paris", "lost"],
      ["Paris", "forfeit"],
      ["Paris", "error"],
      ["London", "lost"],
    ]);
    expect(await archive.stats("Paris")).toEqual({ played: 3, stumped: 1 });
    expect(await archive.stats("London")).toEqual({ played: 1, stumped: 1 });
  });

  it("returns zeros for a thing never played, or only forfeited", async () => {
    const archive = await seeded([["Paris", "forfeit"]]);
    expect(await archive.stats("Paris")).toEqual({ played: 0, stumped: 0 });
    expect(await archive.stats("Nowhere")).toEqual({ played: 0, stumped: 0 });
  });

  it("serves them at /api/stats, counted under the title a redirect lands on", async () => {
    const archive = await seeded([
      ["Eiffel Tower", "won"],
      ["Eiffel Tower", "lost"],
    ]);
    const asked: string[] = [];
    const wiki = (async (url: string) => {
      const title = new URL(url).searchParams.get("titles")!;
      asked.push(title);
      return Response.json({ query: { pages: [{ title: title === "Tour Eiffel" ? "Eiffel Tower" : title }] } });
    }) as typeof fetch;
    const deps = { caps: new Caps(), games: {} as never, jev, stats: (t: string) => archive.stats(t), fetch: wiki };
    const get = (title: string) => handleApi(new Request(`https://x/api/stats?title=${encodeURIComponent(title)}`), "v", deps);

    const res = await get("Tour Eiffel");
    expect(await res.json()).toEqual({ played: 2, stumped: 1 });
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(asked).toEqual(["Tour Eiffel"]);
    expect(await (await get("Big Ben")).json()).toEqual({ played: 0, stumped: 0 });
  });

  it("falls back to the title as given when Wikipedia is down", async () => {
    const archive = await seeded([["Paris", "lost"]]);
    const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    const deps = { caps: new Caps(), games: {} as never, jev, stats: (t: string) => archive.stats(t), fetch: down };
    const res = await handleApi(new Request("https://x/api/stats?title=Paris"), "v", deps);
    expect(await res.json()).toEqual({ played: 1, stumped: 1 });
  });
});
