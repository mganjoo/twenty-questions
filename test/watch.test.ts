import { describe, expect, it } from "vitest";
import { emptyWatch, endLabel, finishedWatch, headStatus, liveTurns, recapView, statusText, stripCells, turnViews, turnsShown, watchReducer, wikiUrl } from "../web/src/lib/watch";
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
    s = watchReducer(s, { type: "paused", reason: "key_invalid", turn: 1 });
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

  it("picks up a stored article note", () => {
    expect(turnViews([{ ...q(1), note: "Born in Cardiff." } as QuestionEvent])[0]!.note).toBe("Born in Cardiff.");
    expect(turnViews([q(1)])[0]!.note).toBeUndefined();
  });

  it("omits the AI guesser-thinking bubble in human mode and merges optimistic pending turns", () => {
    let s = watchReducer(emptyWatch(), { type: "start", id: "h", category: "place", revealCategory: true, guesser: "human", answerer: "a/b", mode: "human" });
    expect(liveTurns(s, false)).toEqual([]);
    expect(liveTurns(s, false, { turn: 1, kind: "question", text: "Is it in Europe?" })).toEqual([
      { turn: 1, kind: "question", text: "Is it in Europe?", answer: null, pending: "answer" },
    ]);
    s = watchReducer(s, q(1));
    // Duplicate move event for the same turn is ignored (POST + SSE idempotency).
    s = watchReducer(s, q(1));
    expect(s.events).toHaveLength(1);
    expect(liveTurns(s, false)).toEqual([{ turn: 1, kind: "question", text: "Q1?", answer: "yes", thinking: undefined, note: undefined }]);
  });
});

describe("stripCells", () => {
  it("marks used, wrong, correct and the current turn", () => {
    const cells = stripCells(turnViews([q(1), g(2, false), q(3, "no")]), false);
    expect(cells.slice(0, 5)).toEqual(["used", "miss", "used", "now", "empty"]);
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
  it("counts what's left and the wrong guesses", () => {
    expect(statusText(headStatus(turnViews([q(1)]), null))).toBe("19 left of 20");
    expect(statusText(headStatus(turns, null))).toBe("17 left of 20 · ✗ 1 wrong");
  });
  it("says how it ended", () => {
    expect(statusText(headStatus(turnViews([q(1)]), result("won", 20)))).toBe("✓ Got it in 20");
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

describe("note events", () => {
  it("put the note on its turn", () => {
    let s = watchReducer(emptyWatch(), q(1));
    s = watchReducer(s, q(2));
    s = watchReducer(s, { type: "note", turn: 1, text: "Welsh, born in Cardiff." });
    expect(turnViews(s.events).map((t) => t.note)).toEqual(["Welsh, born in Cardiff.", undefined]);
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
  it("shows whole: every turn with its note, the end and the look-back, nothing pending", () => {
    const q = { type: "question", turn: 1, question: "Is it in Europe?", answer: "yes", note: "It's in Paris." } as QuestionEvent;
    const g = { type: "guess", turn: 2, guess: "Eiffel Tower", correct: true } as GuessEvent;
    const r = { id: "g", target: { id: "t", title: "Eiffel Tower", category: "place", revid: 1 }, guesser: "a/g", answerer: "a/a", revealCategory: true, outcome: "won", turnsUsed: 2, events: [q, g], recap: "Europe first paid off." } as GameResult;
    const s = finishedWatch(r);
    expect(s.start).toMatchObject({ title: "Eiffel Tower", category: "place", guesser: "a/g", answerer: "a/a" });
    expect(liveTurns(s, true)).toEqual([
      { turn: 1, kind: "question", text: "Is it in Europe?", answer: "yes", note: "It's in Paris." },
      { turn: 2, kind: "guess", text: "Eiffel Tower", answer: "correct" },
    ]);
    expect(recapView(s)).toBe("Europe first paid off.");
    expect(headStatus(liveTurns(s, true), s.result)).toEqual({ kind: "won", turns: 2, wrong: 0 });
  });
});
