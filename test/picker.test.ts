import { describe, expect, it } from "vitest";
import { EXHAUSTED_MESSAGE, freeGamesLabel, pickerState, roundsLeft, type FreeStatus } from "../web/src/lib/picker";

const some: FreeStatus = { available: true, gamesLeft: 5, humanAvailable: true, humanGamesLeft: 5 };

describe("pickerState", () => {
  it("stays unlocked while loading and shows rounds when games are left", () => {
    expect(pickerState(null, "ai")).toEqual({ beside: "none", locked: false });
    expect(pickerState(null, "human")).toEqual({ beside: "none", locked: false });
    expect(pickerState(some, "ai")).toEqual({ beside: "rounds", locked: false });
    expect(pickerState(some, "human")).toEqual({ beside: "rounds", locked: false });
  });

  it("shows exhausted and locks when visitor games or mode daily budget are spent", () => {
    expect(pickerState({ ...some, gamesLeft: 0, humanGamesLeft: 0 }, "ai")).toEqual({ beside: "exhausted", locked: true });
    expect(pickerState({ ...some, available: false, gamesLeft: 0 }, "ai")).toEqual({ beside: "exhausted", locked: true });
    expect(pickerState({ ...some, available: false, gamesLeft: 0, humanAvailable: true, humanGamesLeft: 3 }, "human")).toEqual({
      beside: "rounds",
      locked: false,
    });
    expect(pickerState({ ...some, humanAvailable: false, humanGamesLeft: 0 }, "human")).toEqual({
      beside: "exhausted",
      locked: true,
    });
    expect(EXHAUSTED_MESSAGE).toBe("No free games left today. Back tomorrow.");
  });
});

describe("roundsLeft", () => {
  it("is 0 when the mode's free tier is unavailable and falls back to gamesLeft if humanGamesLeft is omitted", () => {
    expect(roundsLeft({ available: false, gamesLeft: 4, humanAvailable: true, humanGamesLeft: 3 })).toBe(0);
    expect(roundsLeft({ available: false, gamesLeft: 4, humanAvailable: true, humanGamesLeft: 3 }, "human")).toBe(3);
    expect(roundsLeft({ available: true, gamesLeft: 4, humanAvailable: true }, "human")).toBe(4);
    expect(roundsLeft({ available: true, gamesLeft: 4, humanAvailable: false, humanGamesLeft: 3 }, "human")).toBe(0);
    expect(roundsLeft(null)).toBe(0);
    expect(roundsLeft(null, "human")).toBe(0);
    expect(roundsLeft(some)).toBe(5);
    expect(roundsLeft(some, "human")).toBe(5);
  });
});

describe("freeGamesLabel", () => {
  it("stays hidden above three", () => {
    expect(freeGamesLabel(20)).toBeNull();
    expect(freeGamesLabel(4)).toBeNull();
  });
  it("shows the count from three down to one", () => {
    expect(freeGamesLabel(3)).toBe("3 free games left");
    expect(freeGamesLabel(2)).toBe("2 free games left");
    expect(freeGamesLabel(1)).toBe("1 free game left");
  });
  it("leaves zero to the exhausted message", () => {
    expect(freeGamesLabel(0)).toBeNull();
  });
});
