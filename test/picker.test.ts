import { describe, expect, it } from "vitest";
import { pickerState, roundsLeft } from "../web/src/lib/picker";

const some = { available: true, gamesLeft: 5 };

describe("pickerState", () => {
  it("shows rounds left for Flash with rounds", () => {
    expect(pickerState(false, true, some)).toEqual({ beside: "rounds", locked: false });
  });
  it("locks paid models when not connected", () => {
    expect(pickerState(false, false, some)).toEqual({ beside: "connect", locked: true });
  });
  it("locks Flash at 0 rounds or when the budget is gone", () => {
    expect(pickerState(false, true, { available: true, gamesLeft: 0 })).toEqual({ beside: "connect", locked: true });
    expect(pickerState(false, true, { available: false, gamesLeft: 3 })).toEqual({ beside: "connect", locked: true });
  });
  it("unlocks everything when connected", () => {
    expect(pickerState(true, false, null)).toEqual({ beside: "connected", locked: false });
    expect(pickerState(true, true, { available: false, gamesLeft: 0 })).toEqual({ beside: "connected", locked: false });
  });
  it("leaves Flash playable while status loads", () => {
    expect(pickerState(false, true, null)).toEqual({ beside: "none", locked: false });
  });
});

describe("roundsLeft", () => {
  it("is 0 when the free tier is unavailable", () => {
    expect(roundsLeft({ available: false, gamesLeft: 4 })).toBe(0);
    expect(roundsLeft(null)).toBe(0);
    expect(roundsLeft(some)).toBe(5);
  });
});
