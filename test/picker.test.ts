import { describe, expect, it } from "vitest";
import { FREE_PAIR } from "../src/engine/models";
import { keyNote, keyWorks, pickerState, roundsLabel, roundsLeft } from "../web/src/lib/picker";
import { statsLine } from "../web/src/lib/clients";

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

describe("key problems on Home", () => {
  const ok = { connected: true };
  const invalid = { connected: false, error: "key_invalid" as const };
  const broke = { connected: true, error: "key_out_of_credit" as const };
  const state = (auth: Parameters<typeof keyWorks>[0], pair = paid) => pickerState(keyWorks(auth), pair, some);

  it("rejected at sign-in: Connect stays, box locked, yellow note", () => {
    expect(state({ connected: false })).toEqual({ beside: "connect", locked: true });
    expect(keyNote({ connected: false }, "needs_limit", "connect")).toBe("needs_limit");
  });
  it("invalid key: back to Connect with no note", () => {
    expect(state(invalid)).toEqual({ beside: "connect", locked: true });
    expect(keyNote(invalid, null, "connect")).toBeNull();
  });
  it("out of credit: back to Connect with the credit note", () => {
    expect(state(broke)).toEqual({ beside: "connect", locked: true });
    expect(keyNote(broke, null, "connect")).toBe("out_of_credit");
  });
  it("the note goes once connected or on the free pair", () => {
    expect(state(ok)).toEqual({ beside: "connected", locked: false });
    expect(keyNote(ok, null, state(ok).beside)).toBeNull();
    expect(keyNote(broke, "needs_limit", state(broke, FREE_PAIR).beside)).toBeNull();
  });
  it("waits for the server before deciding", () => {
    expect(keyWorks(null)).toBeNull();
    expect(keyNote(null, null, "none")).toBeNull();
  });
});

describe("roundsLabel", () => {
  it("uses the singular for exactly one round", () => {
    expect(roundsLabel(1)).toBe("1 round left");
  });
  it("uses the plural otherwise, including zero", () => {
    expect(roundsLabel(0)).toBe("0 rounds left");
    expect(roundsLabel(2)).toBe("2 rounds left");
  });
});

describe("statsLine", () => {
  it("says once, not 1 time, and leaves out zero stumps", () => {
    expect(statsLine({ played: 12, stumped: 3 })).toBe("Played 12 times · stumped 3");
    expect(statsLine({ played: 1, stumped: 1 })).toBe("Played once · stumped once");
    expect(statsLine({ played: 4, stumped: 0 })).toBe("Played 4 times");
    expect(statsLine({ played: 1, stumped: 0 })).toBe("Played once");
  });

  it("shows nothing for a thing never played, or when stats failed", () => {
    expect(statsLine({ played: 0, stumped: 0 })).toBeNull();
    expect(statsLine(null)).toBeNull();
  });
});
