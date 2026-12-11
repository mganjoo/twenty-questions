import { describe, expect, it } from "vitest";
import type { Message } from "../src/engine/openrouter";
import { CORRECTION, MALFORMED_CALL, NUDGE } from "../src/engine/rules";
import type { GameResult } from "../src/engine/types";
import { debugTranscript } from "../src/server/archive";
import {
  byCategory,
  bashCommand,
  benchCitations,
  exactMatch,
  fromEvents,
  hasAnswererTrace,
  hasSiteFilters,
  inProgress,
  isGameUuid,
  lineCount,
  load,
  marks,
  nextSortDir,
  parseDebugRoute,
  parseSiteQuery,
  preview,
  resolveSiteSort,
  shape,
  siteCategoryOptions,
  siteGameHref,
  siteGamesUrl,
  siteGuesserOptions,
  siteHref,
  splitReasonCitations,
  turnLabel,
} from "../web/src/lib/debug";

const result = (events: GameResult["events"]): GameResult => ({
  id: "g1",
  target: { id: "Paris", title: "Paris", category: "place" },
  guesser: "a/g",
  answerer: "a/a",
  revealCategory: false,
  outcome: "won",
  turnsUsed: 2,
  events,
  usage: { guesser: {} as never, answerer: {} as never, judge: {} as never },
  durationMs: 1,
  startedAt: "",
});

const events: GameResult["events"] = [
  { type: "nudge", text: "hmm" },
  {
    type: "question",
    turn: 1,
    question: "Is it a city?",
    answer: "yes",
    reason: "line 3 says so",
    rejectedReplies: ["Maybe"],
    commands: [{ command: "grep -n city article.txt", output: "3: a city\n4: capital" }],
    cited: [3],
    citedUnseen: [],
    guesserReasoning: "start broad",
  },
  { type: "guess", turn: 2, guess: "Paris", correct: true, method: "alias" },
];

describe("fromEvents", () => {
  const s = fromEvents(result(events));

  it("rebuilds the guesser's turns as tool calls with their answers", () => {
    expect(s.rebuilt).toBe(true);
    expect(s.guesser.map((m) => m.role)).toEqual(["assistant", "user", "assistant", "tool", "assistant", "tool"]);
    expect(s.guesser[1]).toEqual({ role: "user", content: NUDGE });
    const ask = s.guesser[2] as Extract<Message, { role: "assistant" }>;
    expect(ask.reasoning).toBe("start broad");
    expect(ask.tool_calls?.[0]?.function).toEqual({ name: "ask_question", arguments: JSON.stringify({ question: "Is it a city?" }) });
    expect(s.guesser[3]).toMatchObject({ role: "tool", content: "Yes." });
    expect((s.guesser[4] as Extract<Message, { role: "assistant" }>).tool_calls?.[0]?.function.name).toBe("make_guess");
    expect(s.guesser[5]).toMatchObject({ content: "Correct." });
  });

  it("makes one answerer turn per question, with commands, rejected replies and the answer", () => {
    expect(s.answerer.system).toBeNull();
    expect(s.answerer.turns).toHaveLength(1);
    const t = s.answerer.turns[0]!;
    expect(t).toMatchObject({ turn: 1, question: "Is it a city?", answer: "yes" });
    expect(t.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant", "user", "assistant"]);
    const bash = t.messages[1] as Extract<Message, { role: "assistant" }>;
    expect(bashCommand(bash.tool_calls![0]!.function.name, bash.tool_calls![0]!.function.arguments)).toBe("grep -n city article.txt");
    expect(t.messages[2]).toMatchObject({ content: "3: a city\n4: capital" });
    expect(t.messages[4]).toEqual({ role: "user", content: CORRECTION });
    expect(t.messages[5]).toEqual({ role: "assistant", content: "Yes\nline 3 says so" });
    expect(marks(t.messages)).toEqual([null, null, null, "rejected", "correction", null]);
  });
});

describe("shape", () => {
  it("uses the kept transcript when there is one", () => {
    const r = result(events);
    const transcript = debugTranscript(
      { guesser: [{ role: "system", content: "S" }], answerer: { system: "A", turns: [{ question: "Is it a city?", messages: [{ role: "user", content: "Is it a city?" }] }] } },
      r,
    );
    const s = shape({ game: {} as never, result: r, transcript });
    expect(s.rebuilt).toBe(false);
    expect(s.guesser).toEqual([{ role: "system", content: "S" }]);
    expect(s.answerer.system).toBe("A");
    expect(turnLabel(s.answerer.turns[0]!)).toBe("Turn 1 · Is it a city? → yes");
  });

  it("falls back to events without one", () => {
    expect(shape({ game: {} as never, result: result(events), transcript: null }).rebuilt).toBe(true);
  });

  it("handles live DebugGame snapshots with null outcome and partial transcript", () => {
    const partial = { ...result(events.slice(0, 2)), outcome: null };
    const transcript = debugTranscript(
      { guesser: [{ role: "system", content: "S" }], answerer: { system: "A", turns: [{ question: "Is it a city?", messages: [{ role: "user", content: "Is it a city?" }] }] } },
      partial,
    );
    const s = shape({ game: { outcome: null, finished_at: null } as never, result: partial, transcript, live: true, status: "running" });
    expect(s.rebuilt).toBe(false);
    expect(s.answerer.turns).toHaveLength(1);
    expect(turnLabel(s.answerer.turns[0]!)).toBe("Turn 1 · Is it a city? → yes");
  });
});

describe("turnLabel", () => {
  it("reads like the spec's example", () => {
    expect(turnLabel({ turn: 7, question: "Is it a living person?", answer: "yes", messages: [] })).toBe("Turn 7 · Is it a living person? → yes");
    expect(turnLabel({ turn: 3, question: "Is it big?", answer: "not_sure", messages: [] })).toBe("Turn 3 · Is it big? → not sure");
  });

  it("marks a turn the game ended inside", () => {
    expect(turnLabel({ turn: null, question: "Is it red?", answer: null, messages: [] })).toBe("Turn ? · Is it red? → no answer");
  });
});

describe("marks", () => {
  it("marks nudged replies and malformed calls", () => {
    const m: Message[] = [
      { role: "user", content: "Go" },
      { role: "assistant", content: "thinking out loud" },
      { role: "user", content: NUDGE },
      { role: "assistant", content: null, tool_calls: [{ id: "x", type: "function", function: { name: "nope", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "x", content: MALFORMED_CALL },
      { role: "assistant", content: null },
    ];
    expect(marks(m)).toEqual([null, "rejected", "nudge", "rejected", "nudge", null]);
  });
});

describe("helpers", () => {
  it("groups things by category, alphabetically", () => {
    const t = (title: string, category: string) => ({ title, category, games: 1, last_played: "" });
    expect(byCategory([t("Paris", "place"), t("Tiger", "animal"), t("Rome", "place")]).map(([c, l]) => [c, l.map((x) => x.title)])).toEqual([
      ["animal", ["Tiger"]],
      ["place", ["Paris", "Rome"]],
    ]);
  });

  it("finds an exact id among search hits", () => {
    const g = (id: string) => ({ id }) as never;
    expect(exactMatch(" abc-1 ", [g("abc-12"), g("abc-1")])).toEqual({ id: "abc-1" });
    expect(exactMatch("abc", [g("abc-1")])).toBeNull();
  });

  it("counts lines and leaves bash detection to bash", () => {
    expect(lineCount("")).toBe(0);
    expect(lineCount("a\nb")).toBe(2);
    expect(bashCommand("ask_question", '{"command":"x"}')).toBeNull();
  });

  it("filters in-progress live games and detects UUID searches", () => {
    const item = (id: string, status: "running" | "human" | "paused" | "archived" | "missing") => ({
      id,
      startedAt: "2026-12-05T11:00:00.000Z",
      mode: "ai" as const,
      category: "place" as const,
      guesser: "g",
      answerer: "a",
      status,
    });
    expect(inProgress([item("a", "running"), item("b", "archived"), item("c", "human"), item("d", "paused")]).map((g) => g.id)).toEqual(["a", "c", "d"]);
    expect(isGameUuid("0b8a3c52-1f2e-4c8b-9a0d-2e5f6a7b8c9d")).toBe(true);
    expect(isGameUuid("  0B8A3C52-1F2E-4C8B-9A0D-2E5F6A7B8C9D  ")).toBe(true);
    expect(isGameUuid("Paris")).toBe(false);
    expect(isGameUuid("0b8a3c52")).toBe(false);
  });
  it("deduplicates and sorts bench citations while flagging unseen lines", () => {
    expect(benchCitations([88, 3, 88], [88])).toEqual([
      { line: 3, unseen: false },
      { line: 88, unseen: true },
    ]);
    expect(benchCitations([2], [3])).toEqual([
      { line: 2, unseen: false },
      { line: 3, unseen: true },
    ]);
    expect(benchCitations([], [])).toEqual([]);
  });

  it("splits inline [L#] citations and flags unread ranges", () => {
    expect(splitReasonCitations("On Honshu [L3-L5] and symbol [L88].", [88])).toEqual([
      { text: "On Honshu " },
      { text: "[L3-L5]", cite: "seen" },
      { text: " and symbol " },
      { text: "[L88]", cite: "unseen" },
      { text: "." },
    ]);
    expect(splitReasonCitations("Plain explanation.", [])).toEqual([{ text: "Plain explanation." }]);
    expect(splitReasonCitations("", [])).toEqual([]);
  });

  it("detects whether a question turn has any answerer trace", () => {
    const empty = { commands: [], rejectedReplies: [], reason: "", cited: [], citedUnseen: [] };
    expect(hasAnswererTrace(empty)).toBe(false);
    expect(hasAnswererTrace({ ...empty, reason: "Line 2 says so." })).toBe(true);
    expect(hasAnswererTrace({ ...empty, note: "Legacy note." })).toBe(true);
    expect(hasAnswererTrace({ ...empty, commands: [{ command: "head /article.md", output: "hi" }] })).toBe(true);
    expect(hasAnswererTrace({ ...empty, rejectedReplies: ["Maybe"] })).toBe(true);
    expect(hasAnswererTrace({ ...empty, cited: [4] })).toBe(true);
  });
});

describe("load", () => {
  it("maps 401 and 403 to restricted without exposing any payload fields", async () => {
    const r401 = await load("/api/debug/things", async () => Response.json({ error: "sign_in" }, { status: 401 }));
    const r403 = await load("/api/debug/things", async () => Response.json({ error: "forbidden", owner: "leaked" }, { status: 403 }));
    expect(r401).toEqual({ kind: "restricted" });
    expect(r403).toEqual({ kind: "restricted" });
  });

  it("maps an opaque Access login redirect to restricted with reload", async () => {
    let seenInit: RequestInit | undefined;
    const opaque = { type: "opaqueredirect", status: 0, ok: false } as unknown as Response;
    const r = await load("/api/debug/things", async (_url, init) => {
      seenInit = init;
      return opaque;
    });
    expect(seenInit?.redirect).toBe("manual");
    expect(r).toEqual({ kind: "restricted", reload: true });
  });

  it("returns ok data on 200 and error on failures", async () => {
    expect(await load("/api/debug/things", async () => Response.json({ things: [] }))).toEqual({ kind: "ok", data: { things: [] } });
    expect(await load("/api/debug/things", async () => Response.json({ error: "internal" }, { status: 500 }))).toEqual({ kind: "error", status: 500 });
    expect(
      await load("/api/debug/things", async () => {
        throw new TypeError("network");
      }),
    ).toEqual({ kind: "error", status: 0 });
  });
});

describe("site routing, query, and sort helpers", () => {
  it("parses site query params, reports tab, and game back-link routes", () => {
    expect(parseDebugRoute("")).toEqual({
      view: "site",
      query: { q: undefined, guesser: undefined, outcome: undefined, category: undefined, sort: undefined, dir: undefined },
    });
    expect(parseDebugRoute("?q=paris&guesser=human&outcome=won&category=place&sort=turns_used&dir=asc")).toEqual({
      view: "site",
      query: { q: "paris", guesser: "human", outcome: "won", category: "place", sort: "turns_used", dir: "asc" },
    });
    expect(parseDebugRoute("/?guesser=ai&sort=bogus&dir=asc")).toEqual({
      view: "site",
      query: { q: undefined, guesser: "ai", outcome: undefined, category: undefined, sort: undefined, dir: undefined },
    });
    expect(parseDebugRoute("reports")).toEqual({ view: "reports" });
    expect(parseDebugRoute("/reports/")).toEqual({ view: "reports" });
    expect(parseDebugRoute("/0b8a3c52-1f2e-4c8b-9a0d-2e5f6a7b8c9d?guesser=human&sort=title&dir=desc")).toEqual({
      view: "game",
      id: "0b8a3c52-1f2e-4c8b-9a0d-2e5f6a7b8c9d",
      query: { q: undefined, guesser: "human", outcome: undefined, category: undefined, sort: "title", dir: "desc" },
    });
  });

  it("builds clean site hrefs, game hrefs, API URLs, and toggles sort directions", () => {
    expect(parseSiteQuery("dir=asc")).toEqual({
      q: undefined,
      guesser: undefined,
      outcome: undefined,
      category: undefined,
      sort: undefined,
      dir: "asc",
    });
    expect(resolveSiteSort({})).toEqual({ sort: "finished_at", dir: "desc" });
    expect(resolveSiteSort({ sort: "title" })).toEqual({ sort: "title", dir: "asc" });
    expect(resolveSiteSort({ sort: "cost_usd" })).toEqual({ sort: "cost_usd", dir: "desc" });

    expect(nextSortDir("finished_at", "desc", "finished_at", "desc")).toBe("asc");
    expect(nextSortDir("finished_at", "asc", "finished_at", "desc")).toBe("desc");
    expect(nextSortDir("finished_at", "desc", "title", "asc")).toBe("asc");
    expect(nextSortDir(undefined, undefined, "turns_used", "desc")).toBe("desc");

    expect(siteHref({})).toBe("/debug");
    expect(siteHref({ sort: "finished_at", dir: "desc" })).toBe("/debug");
    expect(siteHref({ sort: "finished_at", dir: "asc" })).toBe("/debug?sort=finished_at&dir=asc");
    expect(siteHref({ guesser: "human", outcome: "won", sort: "turns_used", dir: "asc" })).toBe(
      "/debug?guesser=human&outcome=won&sort=turns_used&dir=asc",
    );
    expect(siteGameHref("g-1", { guesser: "human", sort: "title", dir: "asc" })).toBe(
      "/debug/g-1?guesser=human&sort=title&dir=asc",
    );
    expect(siteGamesUrl({ q: "tower", guesser: "ai" }, { limit: 100, offset: 200 })).toBe(
      "/api/debug/games?q=tower&guesser=ai&sort=finished_at&dir=desc&limit=100&offset=200",
    );
    expect(hasSiteFilters({})).toBe(false);
    expect(hasSiteFilters({ sort: "title", dir: "asc" })).toBe(false);
    expect(hasSiteFilters({ guesser: "human" })).toBe(true);
  });

  it("excludes human/ai from model dropdown options and preserves active unknown values", () => {
    expect(siteGuesserOptions(["human", "z/model", "a/model"], "human")).toEqual(["a/model", "z/model"]);
    expect(siteGuesserOptions(["a/model"], "m/custom")).toEqual(["a/model", "m/custom"]);
    expect(siteCategoryOptions(["place", "animal"], "food")).toEqual(["animal", "food", "place"]);
  });
});
