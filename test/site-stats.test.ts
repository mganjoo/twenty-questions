import { describe, expect, it } from "vitest";
import { handleApi } from "../src/relay/handler";
import { Caps } from "../src/relay/caps";
import { D1Archive, STUMPED_PAGE } from "../src/server/archive";
import { LocalD1 } from "./helpers";

type Seed = [guesser: string, answerer: string, outcome: string, turns: number, title?: string];

async function seeded(rows: Seed[]) {
  const db = new LocalD1();
  const archive = new D1Archive(db, "v");
  await archive.stats("warm-up"); // creates the table
  const insert = db.sqlite.prepare("INSERT INTO games VALUES (?, ?, ?, 1, 'city', ?, ?, 0, ?, ?, 0, 1, 'v', '{}')");
  rows.forEach(([g, a, outcome, turns, title], i) =>
    insert.run(`id${String(i).padStart(3, "0")}`, `2026-11-${String(1 + (i % 28)).padStart(2, "0")}T00:00:${String(i % 60).padStart(2, "0")}.${String(i).padStart(3, "0")}Z`, title ?? `Thing ${i}`, g, a, outcome, turns),
  );
  return archive;
}

const mixed: Seed[] = [
  ["g/one", "a/x", "won", 8],
  ["g/one", "a/x", "won", 12],
  ["g/one", "a/y", "lost", 20],
  ["g/one", "a/y", "error", 3],
  ["g/two", "a/x", "won", 10],
  ["g/two", "a/y", "lost", 20],
  ["g/two", "a/y", "lost", 20],
  ["g/two", "a/x", "forfeit", 5],
];

describe("site stats", () => {
  it("counts only won and lost games", async () => {
    const s = await (await seeded(mixed)).siteStats();
    expect(s.played).toBe(6);
    expect(s.stumped).toBe(3);
    expect(s.avgTurnsOnWins).toBe(10);
  });

  it("breaks down by guesser, best win rate first", async () => {
    const s = await (await seeded(mixed)).siteStats();
    expect(s.guessers).toEqual([
      { model: "g/one", games: 3, won: 2, stumped: 1, avgTurnsOnWins: 10 },
      { model: "g/two", games: 3, won: 1, stumped: 2, avgTurnsOnWins: 10 },
    ]);
  });

  it("breaks down by answerer, and a model with no wins has no average", async () => {
    const s = await (await seeded(mixed)).siteStats();
    expect(s.answerers).toEqual([
      { model: "a/x", games: 3, won: 3, stumped: 0, avgTurnsOnWins: 10 },
      { model: "a/y", games: 3, won: 0, stumped: 3, avgTurnsOnWins: null },
    ]);
  });

  it("ties on win rate go to the model with more games", async () => {
    const s = await (
      await seeded([
        ["g/few", "a", "won", 5],
        ["g/many", "a", "won", 5],
        ["g/many", "a", "won", 5],
      ])
    ).siteStats();
    expect(s.guessers.map((r) => r.model)).toEqual(["g/many", "g/few"]);
  });

  it("is all zeros with no played games", async () => {
    const s = await (await seeded([["g", "a", "error", 1]])).siteStats();
    expect(s).toEqual({ played: 0, stumped: 0, avgTurnsOnWins: null, guessers: [], answerers: [] });
  });

  it("excludes human-guesser games from siteStats, stumped, and per-title stats", async () => {
    const archive = await seeded([
      ...mixed,
      ["human", "a/x", "won", 4, "Eiffel Tower"],
      ["human", "a/x", "lost", 20, "Eiffel Tower"],
      ["g/one", "a/x", "won", 9, "Eiffel Tower"],
    ]);
    const s = await archive.siteStats();
    expect(s.played).toBe(7);
    expect(s.stumped).toBe(3);
    expect(s.guessers.map((r) => r.model)).not.toContain("human");
    const stumped = await archive.stumped();
    expect(stumped.games.map((g) => g.guesser)).not.toContain("human");
    const item = await archive.stats("Eiffel Tower");
    expect(item.played).toBe(1);
    expect(item.stumped).toBe(0);
  });
});

describe("stumped games", () => {
  it("lists lost games newest first, nothing identifying", async () => {
    const { games, more } = await (await seeded(mixed)).stumped();
    expect(games.map((g) => g.id)).toEqual(["id006", "id005", "id002"]);
    expect(Object.keys(games[0]!).sort()).toEqual(["category", "finished_at", "guesser", "id", "title"]);
    expect(more).toBe(false);
  });

  it("pages by finished_at", async () => {
    const archive = await seeded(Array.from({ length: STUMPED_PAGE + 5 }, (): Seed => ["g", "a", "lost", 20]));
    const first = await archive.stumped();
    expect(first.games).toHaveLength(STUMPED_PAGE);
    expect(first.more).toBe(true);
    const second = await archive.stumped(first.games.at(-1)!.finished_at);
    expect(second.games).toHaveLength(5);
    expect(second.more).toBe(false);
    const ids = [...first.games, ...second.games].map((g) => g.id);
    expect(new Set(ids).size).toBe(STUMPED_PAGE + 5);
  });
});

describe("/api/stats/site and /api/stats/stumped", () => {
  const deps = (archive: D1Archive) => ({
    caps: new Caps(),
    games: {} as never,
    jev: {} as never,
    site: { stats: () => archive.siteStats(), stumped: (b?: string) => archive.stumped(b) },
  });

  it("serve the numbers, cacheable for a minute", async () => {
    const d = deps(await seeded(mixed));
    const site = await handleApi(new Request("https://x/api/stats/site"), "v", d);
    expect(site.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect((await site.json()).played).toBe(6);

    const stumped = await handleApi(new Request("https://x/api/stats/stumped?before=2026-11-07"), "v", d);
    expect(stumped.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect((await stumped.json()).games.map((g: { id: string }) => g.id)).toEqual(["id005", "id002"]);
  });

  it("404 on other paths", async () => {
    const res = await handleApi(new Request("https://x/api/stats/other"), "v", deps(await seeded([])));
    expect(res.status).toBe(404);
  });
});
