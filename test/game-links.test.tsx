import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { JevClient } from "../src/engine/jev";
import { emptyUsage, type GameResult, type SourceGameSummary } from "../src/engine/types";
import { Caps } from "../src/relay/caps";
import { handleApi, type CapsApi, type GamesApi, type RelayDeps } from "../src/relay/handler";
import { D1Archive } from "../src/server/archive";
import type { GameView, StartEvent, StreamEvent } from "../src/server/events";
import { GameRun, type GameConfig } from "../src/server/runner";
import { EndCard } from "../web/src/convo";
import { coachingView, comparedAiLabel, emptyWatch, finishedWatch, isComparableHumanResult, recapView, sourceGameScoreLine, watchReducer } from "../web/src/lib/watch";
import { LocalD1, MemoryStore, ScriptedClient, driveRun, reply, toolCall } from "./helpers";

const HUMAN_ID = "11111111-1111-4111-8111-111111111111";
const AI_ID_1 = "22222222-2222-4222-8222-222222222222";
const AI_ID_2 = "33333333-3333-4333-8333-333333333333";

function makeResult(overrides: Partial<GameResult> = {}): GameResult {
  return {
    id: HUMAN_ID,
    target: { id: "Eiffel Tower", title: "Eiffel Tower", category: "place", revid: 42 },
    guesser: "human",
    answerer: "anthropic/claude-haiku-5.5",
    answererAuto: true,
    revealCategory: true,
    outcome: "won",
    turnsUsed: 6,
    events: [],
    usage: { guesser: emptyUsage(), answerer: emptyUsage(), judge: emptyUsage() },
    durationMs: 12_000,
    startedAt: "2026-12-05T12:00:00.000Z",
    ...overrides,
  };
}

function makeConfig(overrides: Partial<GameConfig> = {}): GameConfig {
  return {
    id: HUMAN_ID,
    title: "Eiffel Tower",
    revid: 42,
    category: "place",
    redirects: ["Tour Eiffel"],
    article: "# Eiffel Tower\n\nA wrought-iron lattice tower in Paris.\n",
    revealCategory: true,
    guesser: "human",
    answerer: "anthropic/claude-haiku-5.5",
    answererAuto: true,
    mode: "human",
    ...overrides,
  };
}

function wikiFetch(markdown = "Eiffel Tower is a wrought-iron tower in Paris.", title = "Eiffel Tower"): typeof fetch {
  return (async (url: string) => {
    const u = new URL(url);
    if (u.searchParams.get("prop") === "redirects") {
      return Response.json({ query: { pages: [{ title, ns: 0, redirects: [{ title: "Tour Eiffel" }] }] } });
    }
    return Response.json({
      query: { pages: [{ title, ns: 0, revisions: [{ revid: 99 }], extract: markdown }] },
    });
  }) as unknown as typeof fetch;
}

const throwingJev: JevClient = {
  async decide() {
    throw new Error("Jev must not be called for comparison games");
  },
};

function post(path: string, body: unknown, d: RelayDeps) {
  return handleApi(
    new Request(`https://x${path}`, {
      method: "POST",
      headers: { Origin: "https://x", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    "203.0.113.42",
    d,
  );
}

function get(path: string, d: RelayDeps) {
  return handleApi(new Request(`https://x${path}`, { method: "GET" }), "203.0.113.42", d);
}

describe("D1Archive game_links", () => {
  it("enforces 1:1 links, reflects live vs finished state, allows retry after error, and rolls back selectively", async () => {
    const db = new LocalD1();
    const archive = new D1Archive(db, "test-sha");

    await archive.save(makeConfig(), makeResult());
    expect(await archive.linkedAiGame(HUMAN_ID)).toBeNull();

    // Reserve link while AI game is live (not yet in games table).
    expect(await archive.reserveLink(HUMAN_ID, AI_ID_1)).toBe(AI_ID_1);
    expect(await archive.linkedAiGame(HUMAN_ID)).toEqual({ id: AI_ID_1 });

    // Concurrent/duplicate reserve returns the existing winner without replacing it.
    expect(await archive.reserveLink(HUMAN_ID, AI_ID_2)).toBe(AI_ID_1);
    expect(await archive.linkedAiGame(HUMAN_ID)).toEqual({ id: AI_ID_1 });

    // removeLink with a non-matching AI id leaves the winner untouched.
    await archive.removeLink(HUMAN_ID, AI_ID_2);
    expect(await archive.linkedAiGame(HUMAN_ID)).toEqual({ id: AI_ID_1 });

    // removeLink with the matching AI id clears it.
    await archive.removeLink(HUMAN_ID, AI_ID_1);
    expect(await archive.linkedAiGame(HUMAN_ID)).toBeNull();

    // Re-reserve and archive AI_ID_1 as errored: link becomes invisible and replaceable.
    expect(await archive.reserveLink(HUMAN_ID, AI_ID_1)).toBe(AI_ID_1);
    await archive.save(
      makeConfig({ id: AI_ID_1, guesser: "google/gemini-4-hydrogen", mode: undefined }),
      makeResult({ id: AI_ID_1, guesser: "google/gemini-4-hydrogen", outcome: "error", turnsUsed: 2, reason: "interrupted" }),
    );
    expect(await archive.linkedAiGame(HUMAN_ID)).toBeNull();

    // A retry replaces the errored link with AI_ID_2.
    expect(await archive.reserveLink(HUMAN_ID, AI_ID_2)).toBe(AI_ID_2);
    expect(await archive.linkedAiGame(HUMAN_ID)).toEqual({ id: AI_ID_2 });

    // Once AI_ID_2 archives as won, linkedAiGame returns outcome + turnsUsed.
    await archive.save(
      makeConfig({ id: AI_ID_2, guesser: "google/gemini-4-hydrogen", mode: undefined }),
      makeResult({ id: AI_ID_2, guesser: "google/gemini-4-hydrogen", outcome: "won", turnsUsed: 4 }),
    );
    expect(await archive.linkedAiGame(HUMAN_ID)).toEqual({ id: AI_ID_2, outcome: "won", turnsUsed: 4 });
  });
});

describe("handleApi comparison games (fromGameId) and viewGame", () => {
  it("validates UUID, archive-only lookup, and comparable outcomes while ignoring client fields", async () => {
    const db = new LocalD1();
    const archive = new D1Archive(db, "test-sha");
    const started: GameConfig[] = [];
    let wikiCalls = 0;
    const countingFetch = ((url: string) => {
      wikiCalls++;
      return wikiFetch()(url);
    }) as unknown as typeof fetch;

    const games: GamesApi = {
      start: async (cfg) => void started.push(cfg),
      resume: async () => "not_paused",
      events: async () => new Response(null, { status: 404 }),
      // Pretend HUMAN_ID is live in DO before it's archived: fromGameId must still 404.
      access: async (id) => (id === HUMAN_ID ? { mode: "human", canPlay: true } : null),
      finished: (id) => archive.result(id),
    };
    const caps = new Caps();
    const deps: RelayDeps = { caps, games, jev: throwingJev, links: archive, fetch: countingFetch };

    // 1. Invalid UUIDs -> 400 bad_game_id
    for (const bad of ["not-a-uuid", "", null, 123, "11111111-1111-4111-8111-11111111111Z"]) {
      const res = await post("/api/games", { fromGameId: bad }, deps);
      expect(res.status, String(bad)).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_game_id", message: "Invalid game." });
    }

    // 2. Live / unarchived human game -> 404 (never falls back to live DO)
    const liveRes = await post("/api/games", { fromGameId: HUMAN_ID }, deps);
    expect(liveRes.status).toBe(404);
    expect(await liveRes.json()).toEqual({ error: "not_found", message: "Game not found." });
    expect(wikiCalls).toBe(0);

    // 3. Non-human, errored human, and abandoned human games -> 400 not_comparable
    const nonComparable: Array<[string, Partial<GameConfig>, Partial<GameResult>]> = [
      ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", { guesser: "google/gemini-4-hydrogen", mode: undefined }, { guesser: "google/gemini-4-hydrogen", outcome: "won" }],
      ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", {}, { outcome: "error", reason: "boom" }],
      ["cccccccc-cccc-4ccc-8ccc-cccccccccccc", {}, { outcome: "forfeit", forfeitBy: "guesser", reason: "abandoned", turnsUsed: 3 }],
    ];
    for (const [id, cfg, res] of nonComparable) {
      await archive.save(makeConfig({ id, ...cfg }), makeResult({ id, ...res }));
      const r = await post("/api/games", { fromGameId: id }, deps);
      expect(r.status, id).toBe(400);
      expect(await r.json()).toEqual({ error: "not_comparable", message: "Can't compare that game." });
    }
    expect(wikiCalls).toBe(0);

    // 4. Finished human game (gave up) succeeds, ignores spoofed fields, skips Jev & useJudge
    let judgeUsed = 0;
    const spyCaps: CapsApi = {
      status: (v) => caps.status(v),
      claimGame: (v, gid, opts) => caps.claimGame(v, gid, opts),
      pickAnswererModel: () => caps.pickAnswererModel(),
      pickAiModels: () => caps.pickAiModels(),
      useJudge: () => {
        judgeUsed++;
        return false;
      },
      useReport: (v) => caps.useReport(v),
    };
    const depsWithSpy: RelayDeps = { ...deps, caps: spyCaps };
    await archive.save(
      makeConfig(),
      makeResult({
        outcome: "forfeit",
        forfeitBy: "guesser",
        reason: "gave up",
        turnsUsed: 5,
        events: [
          {
            type: "question",
            turn: 1,
            question: "Is it in Europe?",
            answer: "yes",
            reason: "Paris [L1].",
            rejectedReplies: [],
            commands: [],
            cited: [1],
            citedUnseen: [],
          },
        ],
      }),
    );
    const okRes = await post(
      "/api/games",
      {
        fromGameId: HUMAN_ID,
        mode: "human",
        title: "Spoofed Secret",
        category: "food",
        reveal: false,
      },
      depsWithSpy,
    );
    expect(okRes.status).toBe(200);
    const { id: aiId } = (await okRes.json()) as { id: string };
    expect(judgeUsed).toBe(0);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      id: aiId,
      title: "Eiffel Tower",
      category: "place",
      revealCategory: true,
      guesserAuto: true,
      answererAuto: true,
      sourceGame: { id: HUMAN_ID, outcome: "forfeit", turnsUsed: 5, reason: "gave up" },
      sourceEvents: [{ type: "question", turn: 1, question: "Is it in Europe?", answer: "yes" }],
    });

    // 5. Repeat call returns same AI game id without touching caps or Wikipedia again
    const beforeWiki = wikiCalls;
    const beforeLeft = caps.status("203.0.113.42").gamesLeft;
    const repeatRes = await post("/api/games", { fromGameId: HUMAN_ID }, depsWithSpy);
    expect(repeatRes.status).toBe(200);
    expect(await repeatRes.json()).toEqual({ id: aiId });
    expect(wikiCalls).toBe(beforeWiki);
    expect(caps.status("203.0.113.42").gamesLeft).toBe(beforeLeft);
    expect(started).toHaveLength(1);

    // 6. GET /api/games/<humanId> returns live comparedAi + Cache-Control: no-store
    const viewLiveRes = await get(`/api/games/${HUMAN_ID}`, depsWithSpy);
    expect(viewLiveRes.status).toBe(200);
    expect(viewLiveRes.headers.get("Cache-Control")).toBe("no-store");
    const viewLive = (await viewLiveRes.json()) as GameView;
    expect(viewLive).toMatchObject({ status: "finished", comparedAi: { id: aiId } });
    expect(viewLive.status === "finished" ? viewLive.comparedAi : null).toEqual({ id: aiId });

    // 7. Once AI game archives as won, GET /api/games/<humanId> reflects outcome + turnsUsed
    await archive.save(
      started[0]!,
      makeResult({
        id: aiId,
        guesser: started[0]!.guesser,
        answerer: started[0]!.answerer,
        guesserAuto: true,
        outcome: "won",
        turnsUsed: 4,
        sourceGame: started[0]!.sourceGame,
      }),
    );
    const viewDoneRes = await get(`/api/games/${HUMAN_ID}`, depsWithSpy);
    expect(viewDoneRes.headers.get("Cache-Control")).toBe("no-store");
    expect((await viewDoneRes.json()) as GameView).toMatchObject({
      status: "finished",
      comparedAi: { id: aiId, outcome: "won", turnsUsed: 4 },
    });

    // 8. GET /api/games/<aiId> includes sourceGame
    const aiViewRes = await get(`/api/games/${aiId}`, depsWithSpy);
    expect(aiViewRes.status).toBe(200);
    expect((await aiViewRes.json()) as GameView).toMatchObject({
      status: "finished",
      result: { id: aiId, sourceGame: { id: HUMAN_ID, outcome: "forfeit", turnsUsed: 5, reason: "gave up" } },
    });
  });

  it("handles concurrent reserve race, cap failure rollback, start failure rollback, and oversized articles", async () => {
    const db = new LocalD1();
    const archive = new D1Archive(db, "test-sha");
    await archive.save(makeConfig(), makeResult({ outcome: "lost", turnsUsed: 20 }));

    // 1. Oversized article -> 422 without reserving a link
    const bigRes = await post("/api/games", { fromGameId: HUMAN_ID }, {
      caps: new Caps(),
      games: {
        start: async () => {},
        resume: async () => "not_paused",
        events: async () => new Response(null, { status: 404 }),
        access: async () => null,
        finished: (id) => archive.result(id),
      },
      jev: throwingJev,
      links: archive,
      fetch: wikiFetch("x".repeat(400_001)),
    });
    expect(bigRes.status).toBe(422);
    expect(await archive.linkedAiGame(HUMAN_ID)).toBeNull();

    // 2. Concurrent reserve race: reserveLink returns winnerId -> 200 { id: winnerId } without calling claimGame or start
    let claimCalls = 0;
    let startCalls = 0;
    const raceRes = await post("/api/games", { fromGameId: HUMAN_ID }, {
      caps: {
        ...new Caps(),
        status: () => ({ available: true, gamesLeft: 10, humanAvailable: true, humanGamesLeft: 10 }),
        pickAiModels: () => ({ guesser: "google/gemini-4-hydrogen", answerer: "anthropic/claude-haiku-5.5" }),
        pickAnswererModel: () => "anthropic/claude-haiku-5.5",
        claimGame: () => {
          claimCalls++;
          return { ok: true };
        },
        useJudge: () => true,
        useReport: () => true,
      },
      games: {
        start: async () => void startCalls++,
        resume: async () => "not_paused",
        events: async () => new Response(null, { status: 404 }),
        access: async () => null,
        finished: (id) => archive.result(id),
      },
      jev: throwingJev,
      links: {
        linkedAiGame: async () => null,
        reserveLink: async () => AI_ID_1,
        removeLink: async () => {},
      },
      fetch: wikiFetch(),
    });
    expect(raceRes.status).toBe(200);
    expect(await raceRes.json()).toEqual({ id: AI_ID_1 });
    expect(claimCalls).toBe(0);
    expect(startCalls).toBe(0);

    // 3. claimGame returns busy (429) -> removes reserved link
    const busyRes = await post("/api/games", { fromGameId: HUMAN_ID }, {
      caps: {
        status: () => ({ available: true, gamesLeft: 10, humanAvailable: true, humanGamesLeft: 10 }),
        pickAiModels: () => ({ guesser: "google/gemini-4-hydrogen", answerer: "anthropic/claude-haiku-5.5" }),
        pickAnswererModel: () => "anthropic/claude-haiku-5.5",
        claimGame: () => ({ error: "busy" }),
        useJudge: () => true,
        useReport: () => true,
      },
      games: {
        start: async () => {},
        resume: async () => "not_paused",
        events: async () => new Response(null, { status: 404 }),
        access: async () => null,
        finished: (id) => archive.result(id),
      },
      jev: throwingJev,
      links: archive,
      fetch: wikiFetch(),
    });
    expect(busyRes.status).toBe(429);
    expect(await archive.linkedAiGame(HUMAN_ID)).toBeNull();

    // 4. games.start throws -> removes reserved link and rethrows
    await expect(
      post("/api/games", { fromGameId: HUMAN_ID }, {
        caps: new Caps(),
        games: {
          start: async () => {
            throw new Error("DO exploded");
          },
          resume: async () => "not_paused",
          events: async () => new Response(null, { status: 404 }),
          access: async () => null,
          finished: (id) => archive.result(id),
        },
        jev: throwingJev,
        links: archive,
        fetch: wikiFetch(),
      }),
    ).rejects.toThrow("DO exploded");
    expect(await archive.linkedAiGame(HUMAN_ID)).toBeNull();
  });

  it("allows relaunching a linked AI game if the previous one ended in error", async () => {
    const db = new LocalD1();
    const archive = new D1Archive(db, "test-sha");
    await archive.save(makeConfig(), makeResult({ outcome: "won", turnsUsed: 8 }));
    const started: GameConfig[] = [];
    const deps: RelayDeps = {
      caps: new Caps(),
      games: {
        start: async (cfg) => void started.push(cfg),
        resume: async () => "not_paused",
        events: async () => new Response(null, { status: 404 }),
        access: async () => null,
        finished: (id) => archive.result(id),
      },
      jev: throwingJev,
      links: archive,
      fetch: wikiFetch(),
    };

    const first = (await (await post("/api/games", { fromGameId: HUMAN_ID }, deps)).json()) as { id: string };
    // Archive first AI game as errored.
    await archive.save(
      started[0]!,
      makeResult({ id: first.id, guesser: started[0]!.guesser, outcome: "error", turnsUsed: 0, reason: "interrupted" }),
    );
    // GET /api/games/<humanId> omits comparedAi after error.
    const viewAfterErr = (await (await get(`/api/games/${HUMAN_ID}`, deps)).json()) as GameView;
    expect(viewAfterErr.status === "finished" && viewAfterErr.comparedAi).toBeUndefined();

    // Second POST launches a fresh AI game.
    const second = (await (await post("/api/games", { fromGameId: HUMAN_ID }, deps)).json()) as { id: string };
    expect(second.id).not.toBe(first.id);
    expect(started).toHaveLength(2);
    expect(await archive.linkedAiGame(HUMAN_ID)).toEqual({ id: second.id });
  });
});

describe("GameRun sourceGame propagation", () => {
  it("emits sourceGame on SSE start and persists it on archived GameResult (win and error)", async () => {
    const sourceGame: SourceGameSummary = { id: HUMAN_ID, outcome: "won", turnsUsed: 7 };
    const db = new LocalD1();
    const archive = new D1Archive(db, "test-sha");
    const run = new GameRun(new MemoryStore(), archive);
    const cfg: GameConfig = {
      id: AI_ID_1,
      title: "Eiffel Tower",
      revid: 42,
      category: "place",
      redirects: ["Tour Eiffel"],
      article: "# Eiffel Tower\n\nA wrought-iron tower in Paris.\n",
      revealCategory: true,
      guesser: "google/gemini-4-hydrogen",
      answerer: "anthropic/claude-haiku-5.5",
      guesserAuto: true,
      answererAuto: true,
      sourceGame,
    };
    await run.init(cfg);
    const chat = new ScriptedClient([reply(null, [toolCall("make_guess", { guess: "Eiffel Tower" })])]);
    await driveRun(run, () => ({
      chat,
      jev: throwingJev,
      callsPerSide: 20,
    }));

    const res = await run.stream(-1);
    const text = await res!.text();
    const events = text
      .split("\n\n")
      .filter((b) => b.includes("data: "))
      .map((b) => JSON.parse(b.split("data: ")[1]!) as StreamEvent);
    const startEvent = events.find((e): e is StartEvent => e.type === "start");
    expect(startEvent?.sourceGame).toEqual(sourceGame);

    const archived = await archive.result(AI_ID_1);
    expect(archived?.outcome).toBe("won");
    expect(archived?.sourceGame).toEqual(sourceGame);

    // Also preserved on abandoned/error path.
    const errRun = new GameRun(new MemoryStore(), archive);
    await errRun.init({ ...cfg, id: AI_ID_2 });
    await errRun.run(() => {
      throw new Error("missing key");
    });
    const archivedErr = await archive.result(AI_ID_2);
    expect(archivedErr?.outcome).toBe("error");
    expect(archivedErr?.sourceGame).toEqual(sourceGame);
  });
});

describe("watchReducer and comparison UI helpers", () => {
  it("propagates sourceGame through watchReducer and finishedWatch", () => {
    const sourceGame: SourceGameSummary = { id: HUMAN_ID, outcome: "won", turnsUsed: 5 };
    const start: StartEvent = {
      type: "start",
      id: AI_ID_1,
      title: "Eiffel Tower",
      category: "place",
      revealCategory: true,
      guesser: "auto",
      answerer: "auto",
      sourceGame,
    };
    const s1 = watchReducer(emptyWatch(), start);
    expect(s1.start?.sourceGame).toEqual(sourceGame);

    const finished = finishedWatch(makeResult({ id: AI_ID_1, guesser: "google/gemini-4-hydrogen", guesserAuto: true, sourceGame }));
    expect(finished.start?.sourceGame).toEqual(sourceGame);
    expect(finished.result?.sourceGame).toEqual(sourceGame);
  });

  it("formats comparison labels and human score lines per spec", () => {
    expect(isComparableHumanResult(makeResult({ outcome: "won" }))).toBe(true);
    expect(isComparableHumanResult(makeResult({ outcome: "lost" }))).toBe(true);
    expect(isComparableHumanResult(makeResult({ outcome: "forfeit", reason: "gave up" }))).toBe(true);
    expect(isComparableHumanResult(makeResult({ outcome: "forfeit", reason: "abandoned" }))).toBe(false);
    expect(isComparableHumanResult(makeResult({ outcome: "error" }))).toBe(false);
    expect(isComparableHumanResult(makeResult({ guesser: "google/gemini-4-hydrogen", outcome: "won" }))).toBe(false);

    expect(comparedAiLabel({ id: AI_ID_1 })).toBe("Watch AI game →");
    expect(comparedAiLabel({ id: AI_ID_1, outcome: "won", turnsUsed: 9 })).toBe("AI got it in 9 →");
    expect(comparedAiLabel({ id: AI_ID_1, outcome: "lost", turnsUsed: 20 })).toBe("AI was stumped →");
    expect(comparedAiLabel({ id: AI_ID_1, outcome: "forfeit", turnsUsed: 4 })).toBe("See AI game →");

    expect(sourceGameScoreLine({ id: HUMAN_ID, outcome: "won", turnsUsed: 7 })).toBe("You got it in 7");
    expect(sourceGameScoreLine({ id: HUMAN_ID, outcome: "lost", turnsUsed: 20 })).toBe("You ran out of turns");
    expect(sourceGameScoreLine({ id: HUMAN_ID, outcome: "forfeit", turnsUsed: 4, reason: "gave up" })).toBe("You gave up after 4");
    expect(sourceGameScoreLine({ id: HUMAN_ID, outcome: "forfeit", turnsUsed: 0, reason: "gave up" })).toBe("You gave up");
  });

  it("renders EndCard subtitle and comparison buttons cleanly", () => {
    const html = renderToStaticMarkup(
      createElement(
        EndCard,
        {
          win: true,
          text: "Got it in 4",
          title: "Eiffel Tower",
          subtitle: "You got it in 7",
        },
        createElement("div", { className: "end-actions" }, "actions"),
      ),
    );
    expect(html).toContain('<div class="end-sub">You got it in 7</div>');
    expect(html).toContain("Got it in 4");
    expect(html.indexOf("Got it in 4")).toBeLessThan(html.indexOf("You got it in 7"));
    expect(html.indexOf("You got it in 7")).toBeLessThan(html.indexOf("end-actions"));
    expect(html).not.toContain("How yours compared");
    expect(html).not.toContain("coaching");
  });

  it("renders EndCard coaching pending, multi-paragraph loaded below recap, and absent cleanly", () => {
    const pendingHtml = renderToStaticMarkup(
      createElement(EndCard, {
        win: true,
        text: "Got it in 4",
        title: "Eiffel Tower",
        subtitle: "You got it in 7",
        recap: { heading: "Guesser looks back", text: null },
        coaching: { heading: "How yours compared", text: null },
      }),
    );
    expect(pendingHtml).toContain("Guesser looks back");
    expect(pendingHtml).toContain("How yours compared");
    expect(pendingHtml.match(/class="dots"/g)).toHaveLength(2);
    expect(pendingHtml.indexOf("Guesser looks back")).toBeLessThan(pendingHtml.indexOf("How yours compared"));

    const loadedHtml = renderToStaticMarkup(
      createElement(EndCard, {
        win: true,
        text: "Got it in 4",
        title: "Eiffel Tower",
        subtitle: "You got it in 7",
        recap: { heading: "Guesser looks back", text: "Europe first paid off." },
        coaching: {
          heading: "How yours compared",
          text: "You narrowed to Europe on turn 1.\n\nHolding off on narrow guesses until turn 4 saves turns.",
        },
      }),
    );
    expect(loadedHtml).toContain('<div class="end-notes">');
    expect(loadedHtml.match(/class="end-notes"/g)).toHaveLength(1);
    expect(loadedHtml.match(/class="end-note"/g)).toHaveLength(2);
    expect(loadedHtml).not.toContain('class="recap');
    expect(loadedHtml).toContain('<div class="wh-role">Guesser looks back</div>');
    expect(loadedHtml).toContain('<div class="wh-role">How yours compared</div>');
    expect(loadedHtml).toContain('<p class="rise">You narrowed to Europe on turn 1.</p>');
    expect(loadedHtml).toContain('<p class="rise">Holding off on narrow guesses until turn 4 saves turns.</p>');
    expect(loadedHtml.indexOf("Guesser looks back")).toBeLessThan(loadedHtml.indexOf("How yours compared"));

    const recapOnlyHtml = renderToStaticMarkup(
      createElement(EndCard, {
        win: true,
        text: "Got it in 4",
        title: "Eiffel Tower",
        recap: { heading: "Guesser looks back", text: "Europe first paid off." },
      }),
    );
    expect(recapOnlyHtml.match(/class="end-notes"/g)).toHaveLength(1);
    expect(recapOnlyHtml.match(/class="end-note"/g)).toHaveLength(1);
    expect(recapOnlyHtml).toContain('<div class="wh-role">Guesser looks back</div>');
    expect(recapOnlyHtml).not.toContain("How yours compared");

    const neitherHtml = renderToStaticMarkup(
      createElement(EndCard, {
        win: true,
        text: "Got it in 4",
        title: "Eiffel Tower",
      }),
    );
    expect(neitherHtml).not.toContain("end-notes");
  });

  it("tracks coachingPending and merges coaching in watchReducer and coachingView", () => {
    const r = makeResult({ id: AI_ID_1, guesser: "google/gemini-4-hydrogen", outcome: "won", turnsUsed: 4 });
    const pending = watchReducer(emptyWatch(), { type: "result", result: r, recap: "pending", coaching: "pending" });
    expect(pending.recapPending).toBe(true);
    expect(pending.coachingPending).toBe(true);
    expect(recapView(pending)).toBeNull();
    expect(coachingView(pending)).toBeNull();

    const both = watchReducer(pending, { type: "recap", text: "Quick win.", coaching: "Solid first split." });
    expect(both.recapPending).toBe(false);
    expect(both.coachingPending).toBe(false);
    expect(recapView(both)).toBe("Quick win.");
    expect(coachingView(both)).toBe("Solid first split.");

    const recapOnly = watchReducer(pending, { type: "recap", text: "Quick win." });
    expect(recapView(recapOnly)).toBe("Quick win.");
    expect(coachingView(recapOnly)).toBeUndefined();

    const coachingOnly = watchReducer(pending, { type: "recap", coaching: "Solid first split." });
    expect(recapView(coachingOnly)).toBeUndefined();
    expect(coachingView(coachingOnly)).toBe("Solid first split.");

    const failed = watchReducer(pending, { type: "recap" });
    expect(recapView(failed)).toBeUndefined();
    expect(coachingView(failed)).toBeUndefined();

    const reloaded = finishedWatch({ ...r, coaching: "Saved coaching." });
    expect(coachingView(reloaded)).toBe("Saved coaching.");
  });
});
