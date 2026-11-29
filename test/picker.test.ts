import { describe, expect, it } from "vitest";
import { FREE_PAIR } from "../src/engine/models";
import { pickerState, roundsLeft } from "../web/src/lib/picker";

const some = { available: true, gamesLeft: 5 };
const paid = { guesser: "anthropic/claude-opus-5.5", answerer: FREE_PAIR.answerer };
const swapped = { guesser: FREE_PAIR.answerer, answerer: FREE_PAIR.guesser };

describe("pickerState", () => {
  it("shows rounds left for the free pair", () => {
    expect(pickerState(false, FREE_PAIR, some)).toEqual({ beside: "rounds", locked: false });
  });
  it("locks any other pair when not connected", () => {
    expect(pickerState(false, paid, some)).toEqual({ beside: "connect", locked: true });
    expect(pickerState(false, swapped, some)).toEqual({ beside: "connect", locked: true });
    expect(pickerState(false, { guesser: FREE_PAIR.guesser, answerer: FREE_PAIR.guesser }, some)).toEqual({ beside: "connect", locked: true });
  });
  it("locks the free pair at 0 rounds or when the budget is gone", () => {
    expect(pickerState(false, FREE_PAIR, { available: true, gamesLeft: 0 })).toEqual({ beside: "connect", locked: true });
    expect(pickerState(false, FREE_PAIR, { available: false, gamesLeft: 3 })).toEqual({ beside: "connect", locked: true });
  });
  it("unlocks everything when connected", () => {
    expect(pickerState(true, paid, null)).toEqual({ beside: "connected", locked: false });
    expect(pickerState(true, FREE_PAIR, { available: false, gamesLeft: 0 })).toEqual({ beside: "connected", locked: false });
  });
  it("leaves the free pair playable while status loads", () => {
    expect(pickerState(false, FREE_PAIR, null)).toEqual({ beside: "none", locked: false });
    expect(pickerState(false, paid, null)).toEqual({ beside: "connect", locked: true });
  });
  it("holds a paid pair, without Connect, until it's known whether we're connected", () => {
    expect(pickerState(null, paid, some)).toEqual({ beside: "none", locked: true });
    expect(pickerState(null, FREE_PAIR, some)).toEqual({ beside: "rounds", locked: false });
  });
});

describe("roundsLeft", () => {
  it("is 0 when the free tier is unavailable", () => {
    expect(roundsLeft({ available: false, gamesLeft: 4 })).toBe(0);
    expect(roundsLeft(null)).toBe(0);
    expect(roundsLeft(some)).toBe(5);
  });
});
