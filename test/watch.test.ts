import { describe, expect, it } from "vitest";
import { emptyWatch, endLabel, finishedWatch, headStatus, liveTurns, recapView, statusText, stripCells, turnViews, turnsShown, watchLabels, watchReducer, wikiUrl } from "../web/src/lib/watch";
import type { StreamEvent } from "../src/server/events";
import type { GameResult, GuessEvent, QuestionEvent } from "../src/engine/types";

const result = (outcome: GameResult["outcome"], turnsUsed = 7) => ({ outcome, turnsUsed }) as GameResult;

describe("watchReducer", () => {
  it("builds the feed from the stream and clears thinking when a move lands", () => {
    const stream: StreamEvent[] = [
      { type: "start", id: "g", title: "Paris", category: "place", revealCategory: true, guesser: "a", answerer: "b" },
      { type: "thinking", side: "guesser", turn: 1 },
      { type: "thinking", side: "answerer", turn: 1 },
    ];
    let s = stream.reduce(watchReducer, emptyWatch());
    expect(s.start?.title).toBe("Paris");
    expect(s.thinking).toBe("answerer");
    s = watchReducer(s, { type: "question", turn: 1, question: "Is it big?", answer: "yes", reason: "It is.", rejectedReplies: [], commands: [], cited: [], citedUnseen: [] });
    s = watchReducer(s, { type: "nudge", text: "ask" });
    expect(s.thinking).toBeNull();
    expect(s.events).toHaveLength(1);
    expect(turnsShown(s.events)).toBe(1);
    s = watchReducer(s, { type: "thinking", side: "judge", turn: 2 });
    s = watchReducer(s, { type: "result", result: result("won", 2) });
    expect(s).toMatchObject({ thinking: null, result: { outcome: "won" } });
  });

  it("hydrates events from result.events when non-empty, and keeps existing events otherwise", () => {
    const liveQ: QuestionEvent = { ...q(1), reason: "" };
    const fullQ: QuestionEvent = { ...q(1), reason: "It is in Paris [L3-L5]." };
    let s = watchReducer(emptyWatch(), { type: "start", id: "h", category: "place", revealCategory: true, guesser: "human", answerer: "a/b", mode: "human" });
    s = watchReducer(s, liveQ);
    expect((s.events[0] as QuestionEvent).reason).toBe("");

    // Empty/absent result.events preserves existing events.
    const emptyRes = watchReducer(s, { type: "result", result: { outcome: "forfeit", reason: "gave up", turnsUsed: 1, guesser: "human", events: [] } as unknown as GameResult });
    expect(emptyRes.events).toEqual([liveQ]);

    // Non-empty result.events hydrates full unredacted events.
    const fullRes = watchReducer(s, { type: "result", result: { outcome: "forfeit", reason: "gave up", turnsUsed: 1, guesser: "human", events: [fullQ] } as unknown as GameResult });
    expect(fullRes.events).toEqual([fullQ]);
  });

  it("tracks mid-game model handoff events live, across reload replay, and on reconnect without duplicating turns", () => {
    const start: StreamEvent = {
      type: "start",
      id: "fo",
      title: "Eiffel Tower",
      category: "place",
      revealCategory: true,
      guesser: "google/gemini-4-hydrogen",
      answerer: "anthropic/claude-opus-5.5",
    };
    const handoff: StreamEvent = { type: "model", side: "answerer", model: "google/gemini-4-hydrogen" };
    const guesserHandoff: StreamEvent = { type: "model", side: "guesser", model: "anthropic/claude-opus-5.5" };

    // Live progression: start -> q1 -> answerer handoff -> guesser handoff
    let s = [start, q(1), handoff, guesserHandoff].reduce(watchReducer, emptyWatch());
    expect(s.events).toHaveLength(1);
    expect(s.models).toEqual({ answerer: "google/gemini-4-hydrogen", guesser: "anthropic/claude-opus-5.5" });
    expect(
      watchLabels({
        guesser: s.result?.guesser ?? s.models.guesser ?? s.start?.guesser,
        answerer: s.result?.answerer ?? s.models.answerer ?? s.start?.answerer,
      }),
    ).toEqual({
      guesser: { role: "Guesser", label: "Claude Opus 5.5" },
      answerer: { role: "Answerer", label: "Gemini 4 Hydrogen" },
      recapHeading: "Claude Opus 5.5 looks back",
    });

    // Reconnect replays start before model: active models stay at the handed-off ones without regressing.
    s = watchReducer(s, start);
    expect(s.models).toEqual({ answerer: "google/gemini-4-hydrogen", guesser: "anthropic/claude-opus-5.5" });
  });
});

describe("endLabel", () => {
  it("says how the game ended", () => {
    expect(endLabel(result("won", 7))).toEqual({ text: "Got it in 7", win: true });
    expect(endLabel(result("lost")).text).toBe("Stumped");
    expect(endLabel(result("forfeit")).text).toBe("Game over");
    expect(endLabel(result("error")).text).toBe("Game over");
  });
  it("uses human-specific copy for You vs AI", () => {
    expect(endLabel({ outcome: "won", turnsUsed: 5, guesser: "human" } as GameResult)).toEqual({ text: "Got it in 5", win: true });
    expect(endLabel({ outcome: "lost", turnsUsed: 20, guesser: "human" } as GameResult)).toEqual({ text: "Out of turns", win: false });
    expect(endLabel({ outcome: "forfeit", reason: "gave up", turnsUsed: 3, guesser: "human" } as GameResult)).toEqual({ text: "Gave up", win: false });
  });
});

const q = (turn: number, answer: QuestionEvent["answer"] = "yes"): QuestionEvent => ({ type: "question", turn, question: `Q${turn}?`, answer, reason: "r", rejectedReplies: [], commands: [], cited: [], citedUnseen: [] });
const g = (turn: number, correct: boolean): GuessEvent => ({ type: "guess", turn, guess: `G${turn}`, correct, method: "alias" });

describe("liveTurns", () => {
  it("shows the guesser's dots, then the question with the answerer's dots, then the answer", () => {
    let s = watchReducer(emptyWatch(), { type: "thinking", side: "guesser", turn: 1 });
    expect(liveTurns(s, false)).toEqual([{ turn: 1, kind: "question", text: null, answer: null, pending: "question" }]);
    s = watchReducer(s, { type: "thinking", side: "answerer", turn: 1, text: "Q1?" });
    expect(liveTurns(s, false)).toEqual([{ turn: 1, kind: "question", text: "Q1?", answer: null, pending: "answer" }]);
    s = watchReducer(s, q(1));
    s = watchReducer(s, { type: "thinking", side: "guesser", turn: 2 });
    s = watchReducer(s, { type: "thinking", side: "judge", turn: 2, text: "Paris" });
    expect(liveTurns(s, false).map((t) => [t.turn, t.kind, t.text, t.answer, t.pending])).toEqual([
      [1, "question", "Q1?", "yes", undefined],
      [2, "guess", "Paris", null, "answer"],
    ]);
    expect(liveTurns(s, true)).toHaveLength(1);
  });

  it("keeps the question but drops the dots while paused", () => {
    let s = watchReducer(emptyWatch(), { type: "thinking", side: "answerer", turn: 1, text: "Q1?" });
    s = watchReducer(s, { type: "paused", reason: "model_unavailable", turn: 1 });
    expect(liveTurns(s, false)).toEqual([{ turn: 1, kind: "question", text: "Q1?", answer: null, pending: undefined }]);
  });

  it("marks the waiting side as retrying until its call gets through", () => {
    let s = watchReducer(emptyWatch(), { type: "thinking", side: "guesser", turn: 1 });
    s = watchReducer(s, { type: "retrying", side: "guesser", turn: 1, attempt: 1, seconds: 2 });
    expect(liveTurns(s, false)[0]).toMatchObject({ pending: "question", retrying: true });
    s = watchReducer(s, { type: "thinking", side: "guesser", turn: 1 });
    expect(liveTurns(s, false)[0]!.retrying).toBeUndefined();

    s = watchReducer(s, { type: "thinking", side: "answerer", turn: 1, text: "Q1?" });
    s = watchReducer(s, { type: "retrying", side: "answerer", turn: 1, attempt: 3, seconds: 8 });
    expect(liveTurns(s, false)[0]).toMatchObject({ text: "Q1?", pending: "answer", retrying: true });
    expect(liveTurns(watchReducer(s, q(1)), false)[0]!.retrying).toBeUndefined();
    const paused = watchReducer(s, { type: "paused", reason: "model_unavailable", turn: 1 });
    expect(paused.paused).toBe("model_unavailable");
    expect(liveTurns(paused, false)[0]!.retrying).toBeUndefined();
  });

  it("shows stripCites(reason) by default, falling back to legacy note only when stripped reason is empty", () => {
    expect(turnViews([{ ...q(1), reason: "Born in Cardiff [L5]." }])[0]!.note).toBe("Born in Cardiff.");
    expect(turnViews([{ ...q(1), reason: "Born in Cardiff [L5].", note: "Legacy note." }])[0]!.note).toBe("Born in Cardiff.");
    expect(turnViews([{ ...q(1), reason: "", note: "Legacy note." }])[0]!.note).toBe("Legacy note.");
    expect(turnViews([{ ...q(1), reason: "[L3]", note: "Legacy note." }])[0]!.note).toBe("Legacy note.");
    expect(turnViews([{ ...q(1), reason: "[L3]" }])[0]!.note).toBeUndefined();
    expect(turnViews([{ ...q(1), reason: "" }])[0]!.note).toBeUndefined();
    // Hidden while secret is concealed (e.g., live human games or in-progress replays).
    expect(turnViews([{ ...q(1), reason: "Born in Cardiff [L5].", note: "Legacy note." }], { hideNotes: true })[0]!.note).toBeUndefined();
  });

  it("omits the AI guesser-thinking bubble in human mode, sets verbatim on human turns, and merges optimistic pending turns", () => {
    let s = watchReducer(emptyWatch(), { type: "start", id: "h", category: "place", revealCategory: true, guesser: "human", answerer: "a/b", mode: "human" });
    expect(liveTurns(s, false)).toEqual([]);
    expect(liveTurns(s, false, { turn: 1, kind: "question", text: "Is it in Europe?" })).toEqual([
      { turn: 1, kind: "question", text: "Is it in Europe?", answer: null, pending: "answer", verbatim: true },
    ]);
    s = watchReducer(s, q(1));
    // Duplicate move event for the same turn is ignored (POST + SSE idempotency).
    s = watchReducer(s, q(1));
    expect(s.events).toHaveLength(1);
    expect(liveTurns(s, false)).toEqual([{ turn: 1, kind: "question", text: "Q1?", answer: "yes", thinking: undefined, note: undefined, verbatim: true }]);

    // Winning turn in finished human game stays verbatim; AI game omits verbatim.
    s = watchReducer(s, g(2, true));
    expect(liveTurns(s, true).map((t) => t.verbatim)).toEqual([true, true]);
    expect(turnViews([q(1), g(2, true)]).map((t) => t.verbatim)).toEqual([undefined, undefined]);
  });

  it("shows stripCites(reason) live & finished on AI games, post-game only on You games, and on done Replays", () => {
    const humanStart: StreamEvent = { type: "start", id: "h", category: "place", revealCategory: true, guesser: "human", answerer: "a/b", mode: "human" };
    const liveQ: QuestionEvent = { ...q(1), reason: "" };
    const leakedQ: QuestionEvent = { ...q(2), reason: "Located in Paris [L4].", note: "Should stay hidden while live." };
    let live = watchReducer(emptyWatch(), humanStart);
    live = watchReducer(live, liveQ);
    live = watchReducer(live, leakedQ);
    // Strictly free of reason/note while live in You mode.
    expect(liveTurns(live, false).map((t) => t.note)).toEqual([undefined, undefined]);

    // Once ResultEvent arrives, hydrate full events and reveal stripCites(reason) (legacy note only if reason empty).
    const fullEvents = [
      { ...q(1), reason: "It is a wrought-iron lattice tower in Paris [L1] built in 1889 [L12-L14]." },
      { ...q(2, "no"), reason: "[L7]" },
      { ...q(3), reason: "", note: "Legacy fallback note." },
      g(4, true),
    ];
    const done = watchReducer(live, {
      type: "result",
      result: {
        id: "h",
        target: { id: "Eiffel Tower", title: "Eiffel Tower", category: "place", revid: 1 },
        guesser: "human",
        answerer: "a/b",
        revealCategory: true,
        outcome: "won",
        turnsUsed: 4,
        events: fullEvents,
      } as GameResult,
    });
    expect(liveTurns(done, true).map((t) => t.note)).toEqual([
      "It is a wrought-iron lattice tower in Paris built in 1889.",
      undefined,
      "Legacy fallback note.",
      undefined,
    ]);

    // Reloading a finished human game via finishedWatch reveals the same notes retroactively.
    const reloaded = finishedWatch(done.result!);
    expect(liveTurns(reloaded, true).map((t) => t.note)).toEqual([
      "It is a wrought-iron lattice tower in Paris built in 1889.",
      undefined,
      "Legacy fallback note.",
      undefined,
    ]);

    // AI vs AI games show stripCites(reason) live as answers arrive and on finished views.
    let aiLive = watchReducer(emptyWatch(), { type: "start", id: "ai", title: "Eiffel Tower", category: "place", revealCategory: true, guesser: "a/g", answerer: "a/b" });
    aiLive = watchReducer(aiLive, { ...q(1), reason: "Located in Paris [L3]." });
    aiLive = watchReducer(aiLive, { ...q(2), reason: "Built in 1889 [L5].", note: "Old summary." });
    aiLive = watchReducer(aiLive, { ...q(3, "no"), reason: "[L9]" });
    expect(liveTurns(aiLive, false).filter((t) => !t.pending).map((t) => t.note)).toEqual([
      "Located in Paris.",
      "Built in 1889.",
      undefined,
    ]);

    const aiResult = {
      id: "ai",
      target: { id: "Eiffel Tower", title: "Eiffel Tower", category: "place", revid: 1 },
      guesser: "a/g",
      answerer: "a/b",
      revealCategory: true,
      outcome: "won",
      turnsUsed: 3,
      events: aiLive.events,
    } as GameResult;
    const aiFinished = finishedWatch(aiResult);
    expect(liveTurns(aiFinished, true).map((t) => t.note)).toEqual(["Located in Paris.", "Built in 1889.", undefined]);

    // Replays hide notes while playing (hideNotes: true) and surface stripCites(reason) once done (hideNotes: false).
    expect(turnViews(aiResult.events, { hideNotes: true }).map((t) => t.note)).toEqual([undefined, undefined, undefined]);
    expect(turnViews(aiResult.events, { hideNotes: false }).map((t) => t.note)).toEqual(["Located in Paris.", "Built in 1889.", undefined]);
  });
});

describe("turnViews wrong guesses", () => {
  it("maps wrong AI guesses to answer 'no' and winning guesses to 'correct'", () => {
    expect(turnViews([q(1), g(2, false), g(3, true)]).map((t) => [t.turn, t.kind, t.text, t.answer])).toEqual([
      [1, "question", "Q1?", "yes"],
      [2, "guess", "G2", "no"],
      [3, "guess", "G3", "correct"],
    ]);
  });
});

describe("stripCells", () => {
  it("marks used (including wrong guesses), correct and the current turn", () => {
    const cells = stripCells(turnViews([q(1), g(2, false), q(3, "no")]), false);
    expect(cells.slice(0, 5)).toEqual(["used", "used", "used", "now", "empty"]);
    expect(cells).toHaveLength(20);
    const won = stripCells(turnViews([q(1), g(2, true)]), true);
    expect(won.slice(0, 3)).toEqual(["used", "hit", "empty"]);
    expect(won).not.toContain("now");
  });

  it("has no current turn once all twenty are used", () => {
    const all = Array.from({ length: 20 }, (_, i) => q(i + 1));
    expect(stripCells(turnViews(all), false)).toEqual(Array(20).fill("used"));
  });
});

describe("statusText", () => {
  const turns = turnViews([q(1), g(2, false), q(3)]);
  it("counts what's left with singular/plural and without a wrong-guess counter", () => {
    expect(statusText(headStatus(turnViews([q(1)]), null))).toBe("19 questions left");
    expect(statusText(headStatus(turns, null))).toBe("17 questions left");
    const nineteen = Array.from({ length: 19 }, (_, i) => q(i + 1));
    expect(statusText(headStatus(turnViews(nineteen), null))).toBe("1 question left");
  });
  it("says how it ended without a wrong-guess counter", () => {
    expect(statusText(headStatus(turnViews([q(1)]), result("won", 20)))).toBe("✓ Got it in 20");
    expect(statusText(headStatus(turns, result("won", 4)))).toBe("✓ Got it in 4");
    expect(statusText(headStatus(turns, result("lost", 20)))).toBe("Stumped");
    expect(statusText(headStatus(turns, { outcome: "forfeit", reason: "gave up", turnsUsed: 3, guesser: "human" } as GameResult))).toBe("3 asked");
  });
});

describe("wikiUrl", () => {
  it("links the title's article", () => {
    expect(wikiUrl("Matthew Rhys")).toBe("https://en.wikipedia.org/wiki/Matthew_Rhys");
    expect(wikiUrl("AC/DC")).toBe("https://en.wikipedia.org/wiki/AC%2FDC");
    expect(wikiUrl("Pokémon (video game series)")).toBe("https://en.wikipedia.org/wiki/Pok%C3%A9mon_(video_game_series)");
  });
});

describe("recap events", () => {
  it("show dots until the recap lands, then the text, or nothing", () => {
    const r = { outcome: "won", turnsUsed: 2 } as GameResult;
    let s = watchReducer(emptyWatch(), { type: "result", result: r, recap: "pending" });
    expect(recapView(s)).toBeNull();
    expect(recapView(watchReducer(s, { type: "recap", text: "I got there." }))).toBe("I got there.");
    expect(recapView(watchReducer(s, { type: "recap" }))).toBeUndefined();
    expect(recapView(watchReducer(emptyWatch(), { type: "result", result: r }))).toBeUndefined();
  });
});

describe("a finished game opened from its link", () => {
  it("shows whole: every turn with its stripped reason or legacy note, the end and the look-back, nothing pending", () => {
    const q1 = { type: "question", turn: 1, question: "Is it in Europe?", answer: "yes", reason: "It is in Paris [L1]." } as QuestionEvent;
    const q2 = { type: "question", turn: 2, question: "Is it tall?", answer: "yes", note: "Legacy archived note." } as QuestionEvent;
    const g1 = { type: "guess", turn: 3, guess: "Eiffel Tower", correct: true } as GuessEvent;
    const r = { id: "g", target: { id: "t", title: "Eiffel Tower", category: "place", revid: 1 }, guesser: "a/g", answerer: "a/a", revealCategory: true, outcome: "won", turnsUsed: 3, events: [q1, q2, g1], recap: "Europe first paid off." } as GameResult;
    const s = finishedWatch(r);
    expect(s.start).toMatchObject({ title: "Eiffel Tower", category: "place", guesser: "a/g", answerer: "a/a" });
    expect(liveTurns(s, true)).toEqual([
      { turn: 1, kind: "question", text: "Is it in Europe?", answer: "yes", note: "It is in Paris." },
      { turn: 2, kind: "question", text: "Is it tall?", answer: "yes", note: "Legacy archived note." },
      { turn: 3, kind: "guess", text: "Eiffel Tower", answer: "correct" },
    ]);
    expect(recapView(s)).toBe("Europe first paid off.");
    expect(headStatus(liveTurns(s, true), s.result)).toEqual({ kind: "won", turns: 3 });
  });

  it("keeps concrete model ids on finishedWatch for both Auto and non-Auto finished games", () => {
    const base = {
      id: "h1",
      target: { id: "t", title: "Paris", category: "place" as const, revid: 1 },
      guesser: "human",
      answerer: "anthropic/claude-haiku-5.5",
      revealCategory: true,
      outcome: "won" as const,
      turnsUsed: 2,
      events: [q(1), g(2, true)],
    } as GameResult;

    const autoState = finishedWatch({ ...base, answererAuto: true });
    expect(autoState.start?.guesser).toBe("human");
    expect(autoState.start?.answerer).toBe("anthropic/claude-haiku-5.5");
    expect(autoState.result?.answerer).toBe("anthropic/claude-haiku-5.5");
    expect(autoState.result?.answererAuto).toBe(true);

    const concreteState = finishedWatch({ ...base, answererAuto: false });
    expect(concreteState.start?.answerer).toBe("anthropic/claude-haiku-5.5");

    const aiAuto = finishedWatch({
      ...base,
      id: "a1",
      guesser: "google/gemini-4-hydrogen",
      answerer: "anthropic/claude-opus-5.5",
      guesserAuto: true,
      answererAuto: true,
    });
    expect(aiAuto.start?.guesser).toBe("google/gemini-4-hydrogen");
    expect(aiAuto.start?.answerer).toBe("anthropic/claude-opus-5.5");
    expect(aiAuto.result?.guesser).toBe("google/gemini-4-hydrogen");
    expect(aiAuto.result?.answerer).toBe("anthropic/claude-opus-5.5");
  });
});

describe("watchLabels", () => {
  it("shows real model names for concrete ids in AI and Me modes, even when auto flags are set", () => {
    expect(
      watchLabels({
        guesser: "google/gemini-4-hydrogen",
        answerer: "anthropic/claude-opus-5.5",
        guesserAuto: true,
        answererAuto: true,
      }),
    ).toEqual({
      guesser: { role: "Guesser", label: "Gemini 4 Hydrogen" },
      answerer: { role: "Answerer", label: "Claude Opus 5.5" },
      recapHeading: "Gemini 4 Hydrogen looks back",
    });
    expect(
      watchLabels({
        guesser: "human",
        answerer: "anthropic/claude-opus-5.5",
        isHuman: true,
        answererAuto: true,
      }),
    ).toEqual({
      guesser: { role: "Guesser", label: "You" },
      answerer: { role: "Answerer", label: "Claude Opus 5.5" },
      recapHeading: "Guesser looks back",
    });
    expect(
      watchLabels({
        guesser: "google/gemini-4-hydrogen",
        answerer: "anthropic/claude-haiku-5.5",
      }),
    ).toEqual({
      guesser: { role: "Guesser", label: "Gemini 4 Hydrogen" },
      answerer: { role: "Answerer", label: "Claude Haiku 5.5" },
      recapHeading: "Gemini 4 Hydrogen looks back",
    });
  });

  it("reserves role lines with blank model labels while the start event loads (no wrong name or Auto flash)", () => {
    expect(watchLabels({ isHuman: true })).toEqual({
      guesser: { role: "Guesser", label: "You" },
      answerer: { role: "Answerer", label: "\u00a0" },
      recapHeading: "Guesser looks back",
    });
    expect(watchLabels({})).toEqual({
      guesser: { role: "Guesser", label: "\u00a0" },
      answerer: { role: "Answerer", label: "\u00a0" },
      recapHeading: "Guesser looks back",
    });
  });

  it("keeps fallback labels for legacy in-flight 'auto' start events without ever printing Auto", () => {
    expect(watchLabels({ guesser: "human", answerer: "auto", isHuman: true })).toEqual({
      guesser: { label: "You" },
      answerer: { label: "AI" },
      recapHeading: "Guesser looks back",
    });
    expect(watchLabels({ guesser: "auto", answerer: "auto" })).toEqual({
      guesser: { label: "Guesser" },
      answerer: { label: "Answerer" },
      recapHeading: "Guesser looks back",
    });
    expect(watchLabels({ guesser: "google/gemini-4-hydrogen", answerer: "auto" })).toEqual({
      guesser: { role: "Guesser", label: "Gemini 4 Hydrogen" },
      answerer: { role: "Answerer", label: "AI" },
      recapHeading: "Gemini 4 Hydrogen looks back",
    });
    expect(watchLabels({ guesser: "auto", answerer: "anthropic/claude-haiku-5.5" })).toEqual({
      guesser: { role: "Guesser", label: "AI" },
      answerer: { role: "Answerer", label: "Claude Haiku 5.5" },
      recapHeading: "Guesser looks back",
    });
  });
});
