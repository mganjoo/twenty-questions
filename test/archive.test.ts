import { describe, expect, it } from "vitest";
import type { JevClient } from "../src/engine/jev";
import { ModelError, UnavailableError } from "../src/engine/openrouter";
import { emptyUsage } from "../src/engine/types";
import { handleApi } from "../src/relay/handler";
import { Caps } from "../src/relay/caps";
import { D1Archive } from "../src/server/archive";
import { reportSnapshot } from "../src/server/feedback";
import { type GameConfig, GameRun } from "../src/server/runner";
import { LocalD1, MemoryStore, ScriptedClient, driveRun, reply, toolCall } from "./helpers";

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
  category: "place",
  redirects: ["Tour Eiffel"],
  article: "# Eiffel Tower\n\nA wrought-iron tower in Paris.\n",
  revealCategory: false,
  guesser: "google/gemini-4-hydrogen",
  answerer: "google/gemini-3.8-flash",
};

const ask = (q: string) => reply(null, [toolCall("ask_question", { question: q })]);
const guess = (g: string) => reply(null, [toolCall("make_guess", { guess: g })]);
const yes = () => reply("Yes\nIt's in Paris [L3].");

async function play(script: ConstructorParameters<typeof ScriptedClient>[0], opts: { c?: GameConfig; db?: LocalD1; calls?: number } = {}) {
  const db = opts.db ?? new LocalD1();
  const run = new GameRun(new MemoryStore(), new D1Archive(db, "abc1234"));
  await run.init(opts.c ?? config);
  const chat = new ScriptedClient(script);
  await driveRun(run, () => ({ chat, jev, callsPerSide: opts.calls ?? 45 }));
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
      category: "place",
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
    await new GameRun(store, new D1Archive(db, "v")).run(() => ({ chat: new ScriptedClient([]), jev, callsPerSide: 45 }));
    expect(db.rows().map((r) => [r.outcome, JSON.parse(r.result_json).reason])).toEqual([["error", "interrupted"]]);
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
      "INSERT INTO games VALUES (?, ?, ?, 1, 'city', 'g', 'a', 0, ?, 20, 0, 1, 'v', '{}')",
    );
    rows.forEach(([title, outcome], i) => insert.run(`id${i}`, `2026-11-29T00:00:${String(i).padStart(2, "0")}Z`, title, outcome));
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
    expect(await archive.stats("Paris")).toEqual({ played: 3, stumped: 1, lastId: "id2", lastStumpedId: "id2" });
    expect(await archive.stats("London")).toEqual({ played: 1, stumped: 1, lastId: "id5", lastStumpedId: "id5" });
  });

  it("links the latest played-out game and the latest lost one, never a forfeit or error", async () => {
    const archive = await seeded([
      ["Paris", "won"],
      ["Paris", "lost"],
      ["Paris", "won"],
      ["Paris", "error"],
      ["Paris", "forfeit"],
      ["Rome", "won"],
    ]);
    expect(await archive.stats("Paris")).toEqual({ played: 3, stumped: 1, lastId: "id2", lastStumpedId: "id1" });
    expect(await archive.stats("Rome")).toEqual({ played: 1, stumped: 0, lastId: "id5", lastStumpedId: null });
  });

  it("returns zeros for a thing never played, or only forfeited", async () => {
    const archive = await seeded([["Paris", "forfeit"]]);
    const none = { played: 0, stumped: 0, lastId: null, lastStumpedId: null };
    expect(await archive.stats("Paris")).toEqual(none);
    expect(await archive.stats("Nowhere")).toEqual(none);
  });

  it("excludes human-guesser games from per-title stats", async () => {
    const db = new LocalD1();
    const archive = new D1Archive(db, "v");
    await archive.stats("warm-up");
    const insert = db.sqlite.prepare(
      "INSERT INTO games VALUES (?, ?, ?, 1, 'place', ?, 'a', 0, ?, 20, 0, 1, 'v', '{}')",
    );
    insert.run("h1", "2026-11-29T00:00:00Z", "Eiffel Tower", "human", "won");
    insert.run("h2", "2026-11-29T00:00:01Z", "Eiffel Tower", "human", "lost");
    insert.run("a1", "2026-11-29T00:00:02Z", "Eiffel Tower", "g/one", "won");
    expect(await archive.stats("Eiffel Tower")).toEqual({ played: 1, stumped: 0, lastId: "a1", lastStumpedId: null });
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
    expect(await res.json()).toEqual({ played: 2, stumped: 1, lastId: "id1", lastStumpedId: "id1" });
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(asked).toEqual(["Tour Eiffel"]);
    expect(await (await get("Big Ben")).json()).toEqual({ played: 0, stumped: 0, lastId: null, lastStumpedId: null });
  });

  it("falls back to the title as given when Wikipedia is down", async () => {
    const archive = await seeded([["Paris", "lost"]]);
    const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    const deps = { caps: new Caps(), games: {} as never, jev, stats: (t: string) => archive.stats(t), fetch: down };
    const res = await handleApi(new Request("https://x/api/stats?title=Paris"), "v", deps);
    expect(await res.json()).toEqual({ played: 1, stumped: 1, lastId: "id0", lastStumpedId: "id0" });
  });
});

// Authenticated for the debug API; the Access JWT gate itself is tested in access.test.ts.
const get = async (archive: D1Archive, path: string) => {
  const deps = { caps: new Caps(), games: {} as never, jev, debug: archive, debugAccess: { verify: async () => true } };
  const res = await handleApi(new Request(`https://x${path}`), "v", deps);
  return { status: res.status, body: (await res.json()) as any };
};

describe("transcripts and the debug API", () => {

  it("saves both models' messages and serves them with the game", async () => {
    const db = new LocalD1();
    const c = { ...config, id: "0f1e2d3c-aaaa-bbbb-cccc-000000000001" };
    const thinking = { ...ask("Is it in Europe?"), message: { ...ask("Is it in Europe?").message, reasoning: "start broad" } };
    await play([thinking, reply(null, [toolCall("bash", { command: "grep -n Paris /article.md" })]), yes(), guess("the Eiffel Tower")], { c, db });
    expect(db.transcripts()).toHaveLength(1);
    const archive = new D1Archive(db, "v");
    const { status, body } = await get(archive, `/api/debug/games/${c.id}`);
    expect(status).toBe(200);
    expect(body.game).toMatchObject({ id: c.id, outcome: "won", target_title: "Eiffel Tower" });
    expect(body.game.result_json).toBeUndefined();
    expect(body.result).toMatchObject({ outcome: "won", turnsUsed: 2 });
    const g = body.transcript.guesser;
    expect(g[0]).toMatchObject({ role: "system" });
    expect(g.filter((m: any) => m.role === "assistant").map((m: any) => m.tool_calls[0].function.name)).toEqual(["ask_question", "make_guess"]);
    expect(g[2]).toMatchObject({ reasoning: "start broad" });
    expect(body.transcript.answerer.system).toContain("Eiffel Tower");
    const [turn] = body.transcript.answerer.turns;
    expect(turn).toMatchObject({ turn: 1, question: "Is it in Europe?", answer: "yes" });
    expect(turn.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(turn.messages[2].content).toContain("A wrought-iron tower in Paris.");
    expect(JSON.stringify(db.transcripts())).not.toMatch(new RegExp(`${VISITOR}|visitor|owner|payer|sk-or`));
  });

  it("saves the transcript of a game that ended in an error, up to the failure", async () => {
    const db = new LocalD1();
    await play([ask("Q1?"), () => { throw new Error("boom"); }], { db });
    expect(db.rows().map((r) => r.outcome)).toEqual(["error"]);
    const t = JSON.parse(db.transcripts()[0]!.json);
    expect(t.guesser.at(-1)).toMatchObject({ tool_calls: [{ function: { name: "ask_question" } }] });
    expect(t.answerer.turns).toEqual([{ question: "Q1?", messages: [{ role: "user", content: "Q1?" }] }]);
    const body = (await get(new D1Archive(db, "v"), "/api/debug/games/g1")).body;
    expect(body.transcript.answerer.turns[0]).toMatchObject({ turn: null, answer: null });
  });

  it("serves an older game with no transcript, and 404s an unknown one", async () => {
    const db = new LocalD1();
    const archive = new D1Archive(db, "v");
    const { run } = await play([guess("Eiffel Tower")], { db });
    db.sqlite.exec("DELETE FROM transcripts");
    const { body } = await get(archive, "/api/debug/games/g1");
    expect(body.transcript).toBeNull();
    expect(body.result).toEqual(await run.result());
    expect((await get(archive, "/api/debug/games/ffff")).status).toBe(404);
  });

  it("finds games by id prefix or title, newest first, and lists things", async () => {
    const db = new LocalD1();
    const archive = new D1Archive(db, "v");
    await archive.stats("warm-up");
    const insert = db.sqlite.prepare("INSERT INTO games VALUES (?, ?, ?, 1, ?, 'g', 'a', 0, 'won', 3, 0.01, 1, 'v', '{}')");
    insert.run("abc123-1", "2026-11-28T00:00:00Z", "Eiffel Tower", "place");
    insert.run("abd456-2", "2026-11-29T00:00:00Z", "Tower of London", "place");
    insert.run("ffe789-3", "2026-11-30T00:00:00Z", "Tiger", "animal");
    const ids = async (qs: string) => (await get(archive, `/api/debug/games${qs}`)).body.games.map((g: any) => g.id);
    expect(await ids("")).toEqual(["ffe789-3", "abd456-2", "abc123-1"]);
    expect(await ids("?q=ab")).toEqual(["abd456-2", "abc123-1"]);
    expect(await ids("?q=abc")).toEqual(["abc123-1"]);
    expect(await ids("?q=tOWer")).toEqual(["abd456-2", "abc123-1"]);
    expect(await ids("?q=tower&before=2026-11-29T00:00:00Z")).toEqual(["abc123-1"]);
    expect(await ids("?limit=1")).toEqual(["ffe789-3"]);
    expect(await ids("?q=nothing")).toEqual([]);
    const [first] = (await get(archive, "/api/debug/games?q=tiger")).body.games;
    expect(first).toEqual({
      id: "ffe789-3",
      finished_at: "2026-11-30T00:00:00Z",
      title: "Tiger",
      category: "animal",
      guesser: "g",
      answerer: "a",
      outcome: "won",
      turns_used: 3,
      cost_usd: 0.01,
      app_version: "v",
    });
    insert.run("ffe789-4", "2026-11-27T00:00:00Z", "Tiger", "animal");
    expect((await get(archive, "/api/debug/things")).body.things).toEqual([
      { title: "Tiger", category: "animal", games: 2, last_played: "2026-11-30T00:00:00Z" },
      { title: "Tower of London", category: "place", games: 1, last_played: "2026-11-29T00:00:00Z" },
      { title: "Eiffel Tower", category: "place", games: 1, last_played: "2026-11-28T00:00:00Z" },
    ]);
  });

  it("filters, sorts, paginates, and returns facets from /api/debug/games", async () => {
    const db = new LocalD1();
    const archive = new D1Archive(db, "v");
    await archive.stats("warm-up");
    const insert = db.sqlite.prepare(
      "INSERT INTO games VALUES (?, ?, ?, 1, ?, ?, ?, 0, ?, ?, ?, 1, 'v', '{}')",
    );
    // Deliberately include ties on finished_at, mixed-case titles, human + multiple AI guessers, outcomes, categories.
    insert.run("g-1", "2026-11-28T10:00:00Z", "zebra", "animal", "human", "anthropic/haiku", "won", 8, 0.005);
    insert.run("g-2", "2026-11-29T10:00:00Z", "Apple", "food", "google/gemini", "openai/gpt", "lost", 20, 0.04);
    insert.run("g-3", "2026-11-29T10:00:00Z", "Banana", "food", "anthropic/opus", "anthropic/haiku", "forfeit", 4, 0.02);
    insert.run("g-4", "2026-11-30T10:00:00Z", "Cat", "animal", "human", "google/flash", "error", 1, 0.001);
    insert.run("g-5", "2026-11-27T10:00:00Z", "Delta", "place", "google/gemini", "google/flash", "won", 12, 0.015);

    const fetchIds = async (qs: string) => {
      const { status, body } = await get(archive, `/api/debug/games${qs}`);
      expect(status).toBe(200);
      return body;
    };

    // Default sort: finished_at DESC, tie-broken by id DESC (g-3 before g-2 at 2026-11-29).
    const all = await fetchIds("");
    expect(all.games.map((g: any) => g.id)).toEqual(["g-4", "g-3", "g-2", "g-1", "g-5"]);
    expect(all.total).toBe(5);
    expect(all.totalAll).toBe(5);
    expect(all.facets).toEqual({
      guessers: ["anthropic/opus", "google/gemini", "human"],
      categories: ["animal", "food", "place"],
    });

    // Filtering: guesser=human, guesser=ai, exact model, outcome, category, combined.
    const human = await fetchIds("?guesser=human");
    expect(human.games.map((g: any) => g.id)).toEqual(["g-4", "g-1"]);
    expect(human.total).toBe(2);
    expect(human.totalAll).toBe(5);
    expect(human.facets.guessers).toEqual(["anthropic/opus", "google/gemini", "human"]);

    const ai = await fetchIds("?guesser=ai");
    expect(ai.games.map((g: any) => g.id)).toEqual(["g-3", "g-2", "g-5"]);
    expect(ai.total).toBe(3);

    const model = await fetchIds("?guesser=google%2Fgemini");
    expect(model.games.map((g: any) => g.id)).toEqual(["g-2", "g-5"]);

    expect((await fetchIds("?outcome=won")).games.map((g: any) => g.id)).toEqual(["g-1", "g-5"]);
    expect((await fetchIds("?category=food")).games.map((g: any) => g.id)).toEqual(["g-3", "g-2"]);
    expect((await fetchIds("?guesser=human&outcome=won&category=animal&q=zeb")).games.map((g: any) => g.id)).toEqual(["g-1"]);

    // Sorting: all 7 columns in both directions (case-insensitive text, deterministic tiebreakers).
    const ids = async (qs: string) => (await fetchIds(qs)).games.map((g: any) => g.id);
    expect(await ids("?sort=finished_at&dir=asc")).toEqual(["g-5", "g-1", "g-3", "g-2", "g-4"]);
    expect(await ids("?sort=finished_at&dir=desc")).toEqual(["g-4", "g-3", "g-2", "g-1", "g-5"]);

    expect(await ids("?sort=title&dir=asc")).toEqual(["g-2", "g-3", "g-4", "g-5", "g-1"]);
    expect(await ids("?sort=title&dir=desc")).toEqual(["g-1", "g-5", "g-4", "g-3", "g-2"]);

    expect(await ids("?sort=guesser&dir=asc")).toEqual(["g-3", "g-2", "g-5", "g-4", "g-1"]);
    expect(await ids("?sort=guesser&dir=desc")).toEqual(["g-4", "g-1", "g-2", "g-5", "g-3"]);

    expect(await ids("?sort=answerer&dir=asc")).toEqual(["g-3", "g-1", "g-4", "g-5", "g-2"]);
    expect(await ids("?sort=answerer&dir=desc")).toEqual(["g-2", "g-4", "g-5", "g-3", "g-1"]);

    expect(await ids("?sort=outcome&dir=asc")).toEqual(["g-4", "g-3", "g-2", "g-1", "g-5"]);
    expect(await ids("?sort=outcome&dir=desc")).toEqual(["g-1", "g-5", "g-2", "g-3", "g-4"]);

    expect(await ids("?sort=turns_used&dir=asc")).toEqual(["g-4", "g-3", "g-1", "g-5", "g-2"]);
    expect(await ids("?sort=turns_used&dir=desc")).toEqual(["g-2", "g-5", "g-1", "g-3", "g-4"]);

    expect(await ids("?sort=cost_usd&dir=asc")).toEqual(["g-4", "g-1", "g-5", "g-3", "g-2"]);
    expect(await ids("?sort=cost_usd&dir=desc")).toEqual(["g-2", "g-3", "g-5", "g-1", "g-4"]);

    // Default dir per column when dir is omitted.
    expect(await ids("?sort=title")).toEqual(["g-2", "g-3", "g-4", "g-5", "g-1"]);
    expect(await ids("?sort=turns_used")).toEqual(["g-2", "g-5", "g-1", "g-3", "g-4"]);

    // Invalid sort/dir fall back cleanly without errors.
    expect(await ids("?sort=bogus;DROP+TABLE+games&dir=asc")).toEqual(["g-4", "g-3", "g-2", "g-1", "g-5"]);
    expect(await ids("?sort=title&dir=sideways")).toEqual(["g-2", "g-3", "g-4", "g-5", "g-1"]);

    // Pagination: limit & offset, including clamping.
    const page1 = await fetchIds("?limit=2&offset=0");
    expect(page1.games.map((g: any) => g.id)).toEqual(["g-4", "g-3"]);
    expect(page1.total).toBe(5);
    const page2 = await fetchIds("?limit=2&offset=2");
    expect(page2.games.map((g: any) => g.id)).toEqual(["g-2", "g-1"]);
    const page3 = await fetchIds("?limit=2&offset=4");
    expect(page3.games.map((g: any) => g.id)).toEqual(["g-5"]);
    expect((await fetchIds("?limit=-5&offset=-3")).games.map((g: any) => g.id)).toEqual(["g-4"]);
    expect((await archive.siteGames({ sort: "invalid" as any, dir: "asc", limit: 999 })).games).toHaveLength(5);
  });

  it("falls back to findGames when a DebugApi stub omits siteGames", async () => {
    const stub = {
      findGames: async () => [],
      things: async () => [],
      game: async () => null,
      feedback: async () => [],
    };
    const res = await handleApi(new Request("https://x/api/debug/games?q=paris"), "v", {
      caps: new Caps(),
      games: {} as never,
      jev,
      debug: stub,
      debugAccess: { verify: async () => true },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ games: [] });
  });
});

describe("reports", () => {
  const ID = "0f1e2d3c-aaaa-bbbb-cccc-00000000000f";
  const c = { ...config, id: ID };

  // The worker's lookup: the runner first, then the archive.
  function setup(run: GameRun | null, db: LocalD1, caps = new Caps()) {
    const archive = new D1Archive(db, "abc1234");
    const feedback = {
      source: async (id: string) => (id === ID && run ? await run.reportSource() : null) ?? (await archive.reportSource(id)),
      add: (r: Parameters<D1Archive["addFeedback"]>[0]) => archive.addFeedback(r),
    };
    const post = async (body: unknown, visitor = VISITOR) =>
      handleApi(new Request("https://x/api/feedback", { method: "POST", headers: { Origin: "https://x" }, body: JSON.stringify(body) }), visitor, { caps, games: {} as never, jev, feedback });
    const rows = () => db.sqlite.prepare("SELECT * FROM feedback ORDER BY created_at").all() as any[];
    return { post, rows, archive };
  }

  it("stores a turn's snapshot from a paused game that never finishes", async () => {
    const db = new LocalD1();
    const run = new GameRun(new MemoryStore(), new D1Archive(db, "abc1234"));
    await run.init(c);
    const down = () => {
      throw new UnavailableError([{ status: 503, body: "busy" }] as never);
    };
    const chat = new ScriptedClient([ask("Is it in Europe?"), yes(), ask("Is it tall?"), down]);
    await driveRun(run, () => ({ chat, jev, callsPerSide: 45 }));
    const { post, rows, archive } = setup(run, db);
    expect(await archive.reportSource(ID)).toBeNull();
    const res = await post({ gameId: ID, turn: 1, text: "  It is in Europe, but the reason is off.  " });
    expect(res.status).toBe(200);
    const [row] = rows();
    expect(row).toMatchObject({ game_id: ID, turn: 1, kind: "factual_error", text: "It is in Europe, but the reason is off.", app_version: "abc1234" });
    expect(JSON.parse(row.snapshot_json)).toEqual({
      title: "Eiffel Tower",
      revid: 42,
      guesser: config.guesser,
      answerer: config.answerer,
      turn: { turn: 1, kind: "question", question: "Is it in Europe?", answer: "yes", reason: expect.stringContaining("Paris") },
    });
    // Turn 2 was never answered.
    expect((await post({ gameId: ID, turn: 2, text: "x" })).status).toBe(400);
  });

  it("reports on a finished game from the archive, for the whole game", async () => {
    const db = new LocalD1();
    await play([ask("Is it in Europe?"), yes(), guess("the Eiffel Tower")], { c, db });
    const { post, rows } = setup(null, db);
    expect((await post({ gameId: ID, turn: null, text: "whole thing" })).status).toBe(200);
    expect((await post({ gameId: ID, turn: 2, text: "guess" })).status).toBe(200);
    const [whole, guessed] = rows();
    expect(whole.turn).toBeNull();
    expect(JSON.parse(whole.snapshot_json)).toEqual({ title: "Eiffel Tower", revid: 42, guesser: config.guesser, answerer: config.answerer });
    expect(JSON.parse(guessed.snapshot_json).turn).toEqual({ turn: 2, kind: "guess", question: "the Eiffel Tower", answer: "correct" });
  });

  it("rejects unknown games, bad text and bad turns", async () => {
    const db = new LocalD1();
    await play([ask("Is it in Europe?"), yes(), guess("the Eiffel Tower")], { c, db });
    const { post, rows } = setup(null, db);
    const status = async (b: unknown) => (await post(b)).status;
    expect(await status({ gameId: "0f1e2d3c-aaaa-bbbb-cccc-000000000000", turn: null, text: "x" })).toBe(404);
    expect(await status({ gameId: "g1", turn: null, text: "x" })).toBe(404);
    expect(await status({ turn: null, text: "x" })).toBe(404);
    expect(await status({ gameId: ID, turn: null, text: "   " })).toBe(400);
    expect(await status({ gameId: ID, turn: null })).toBe(400);
    expect(await status({ gameId: ID, turn: null, text: "x".repeat(1001) })).toBe(400);
    expect(await status({ gameId: ID, turn: 1.5, text: "x" })).toBe(400);
    expect(await status({ gameId: ID, turn: "1", text: "x" })).toBe(400);
    expect(await status({ gameId: ID, turn: 9, text: "x" })).toBe(400);
    expect(await status({ gameId: ID, turn: 1, text: "x".repeat(1000) })).toBe(200);
    expect(rows()).toHaveLength(1);
  });

  it("allows 10 reports per visitor a day", async () => {
    const db = new LocalD1();
    await play([guess("the Eiffel Tower")], { c, db });
    const { post, rows } = setup(null, db);
    for (let i = 0; i < 10; i++) expect((await post({ gameId: ID, turn: null, text: `r${i}` })).status).toBe(200);
    expect((await post({ gameId: ID, turn: null, text: "one more" })).status).toBe(429);
    expect((await post({ gameId: ID, turn: null, text: "someone else" }, "198.51.100.1")).status).toBe(200);
    expect(rows()).toHaveLength(11);
    // Bad requests don't use one up.
    const fresh = setup(null, db);
    for (let i = 0; i < 12; i++) await fresh.post({ gameId: ID, turn: null, text: "" });
    expect((await fresh.post({ gameId: ID, turn: null, text: "ok" })).status).toBe(200);
  });

  it("stores nothing that identifies the viewer", async () => {
    const db = new LocalD1();
    await play([guess("the Eiffel Tower")], { c, db });
    const { post, rows } = setup(null, db);
    await post({ gameId: ID, turn: 1, text: "x" });
    expect(JSON.stringify(rows())).not.toMatch(new RegExp(`${VISITOR}|visitor|owner|payer|sk-or`));
    const cols = db.sqlite.prepare("SELECT name FROM pragma_table_info('feedback')").all().map((c) => c.name);
    expect(cols).not.toEqual(expect.arrayContaining([expect.stringMatching(/ip|visitor|key|agent|cookie|owner/)]));
  });

  it("lists reports to the debug route, newest first, and by game", async () => {
    const db = new LocalD1();
    const archive = new D1Archive(db, "v");
    await archive.addFeedback({ gameId: "a", turn: 1, kind: "factual_error", text: "old", snapshot: {} }, new Date("2026-11-01T00:00:00Z"));
    await archive.addFeedback({ gameId: "b", turn: null, kind: "factual_error", text: "new", snapshot: {} }, new Date("2026-11-02T00:00:00Z"));
    expect((await get(archive, "/api/debug/feedback")).body.feedback.map((r: any) => r.text)).toEqual(["new", "old"]);
    expect((await get(archive, "/api/debug/feedback?game=a")).body.feedback.map((r: any) => r.text)).toEqual(["old"]);
  });
});

describe("reportSnapshot", () => {
  const g = { title: "T", revid: 1, guesser: "g", answerer: "a" };
  const q = { type: "question", turn: 3, question: "Q?", answer: "no", reason: "R", rejectedReplies: [], commands: [], cited: [], citedUnseen: [] } as const;
  it("keeps the answerer's reason on a question turn", () => {
    expect(reportSnapshot({ ...g, events: [q] }, 3)?.turn).toEqual({ turn: 3, kind: "question", question: "Q?", answer: "no", reason: "R" });
  });
  it("takes an archived game's legacy note from the question", () => {
    expect(reportSnapshot({ ...g, events: [{ ...q, note: "M" }] }, 3)?.turn?.note).toBe("M");
  });
  it("is null for a turn that wasn't answered", () => {
    expect(reportSnapshot({ ...g, events: [q] }, 4)).toBeNull();
  });
});

describe("a game's page", () => {
  const view = (archive: D1Archive, id: string, runs: Record<string, GameRun> = {}) =>
    handleApi(new Request(`https://x/api/games/${id}`), VISITOR, {
      caps: new Caps(),
      jev,
      games: {
        start: async () => {},
        resume: async () => "not_paused",
        events: async () => new Response(""),
        access: async (id, playToken) => (runs[id] ? runs[id].access(playToken) : null),
        finished: (id) => archive.result(id),
      },
    });

  it("serves a finished game whole from the archive, without its transcript or who played it", async () => {
    const db = new LocalD1();
    const c: GameConfig = { ...config, id: "0f1e2d3c-aaaa-bbbb-cccc-000000000002" };
    const { run } = await play([ask("Is it in Europe?"), yes(), guess("the Eiffel Tower")], { c, db });
    expect(db.transcripts()).toHaveLength(1);
    const res = await view(new D1Archive(db, "v"), c.id);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ status: "finished", result: await run.result() });
    expect(Object.keys(JSON.parse(text))).toEqual(["status", "result"]);
    for (const leak of [VISITOR, "transcript", "payer", "grep", "wrought-iron"]) expect(text).not.toContain(leak);
  });

  it("points a game still in its runner at the live stream", async () => {
    const run = new GameRun(new MemoryStore());
    const id = "0f1e2d3c-aaaa-bbbb-cccc-000000000003";
    await run.init({ ...config, id });
    const res = await view(new D1Archive(new LocalD1(), "v"), id, { [id]: run });
    expect(await res.json()).toEqual({ status: "live" });
  });

  it("says not found for a malformed id or one that never existed", async () => {
    const archive = new D1Archive(new LocalD1(), "v");
    for (const id of ["not-a-uuid", "0f1e2d3c-aaaa-bbbb-cccc-00000000ffff", "..%2Fdebug"]) {
      const res = await view(archive, id);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found", message: "Game not found." });
    }
  });
});

describe("live game access", () => {
  it("returns metadata for live games and null for unknown ones", async () => {
    const free = new GameRun(new MemoryStore());
    await free.init(config);
    expect(await free.access()).toEqual({});
    expect(await new GameRun(new MemoryStore()).access()).toBeNull();
  });
});
