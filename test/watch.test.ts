import { describe, expect, it } from "vitest";
import { emptyWatch, endLabel, turnsShown, watchReducer } from "../web/src/lib/watch";
import type { StreamEvent } from "../src/server/events";
import type { GameResult } from "../src/engine/types";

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
});
