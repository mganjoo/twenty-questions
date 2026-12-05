import { describe, expect, it } from "vitest";
import { AUTO_ANSWERER, FREE_PAIR } from "../src/engine/models";
import { EXHAUSTED_MESSAGE, freeGamesLabel, keyNote, keyWorks, pickerState, roundsLabel, roundsLeft, type FreeStatus } from "../web/src/lib/picker";

const some: FreeStatus = { connectEnabled: true, available: true, gamesLeft: 5, humanAvailable: true, humanGamesLeft: 5 };
const someOff: FreeStatus = { connectEnabled: false, available: true, gamesLeft: 5, humanAvailable: true, humanGamesLeft: 5 };
const paid = { guesser: "anthropic/claude-opus-5.5", answerer: FREE_PAIR.answerer };
const flashAnswers = { guesser: FREE_PAIR.guesser, answerer: "google/gemini-3.8-flash" };
const autoHuman = { guesser: FREE_PAIR.guesser, answerer: AUTO_ANSWERER };

describe("pickerState (connectEnabled: true)", () => {
  it("shows rounds left for the free pair", () => {
    expect(pickerState(false, FREE_PAIR, some)).toEqual({ beside: "rounds", locked: false });
  });
  it("locks any other pair when not connected", () => {
    expect(pickerState(false, paid, some)).toEqual({ beside: "connect", locked: true });
    expect(pickerState(false, flashAnswers, some)).toEqual({ beside: "connect", locked: true });
    expect(pickerState(false, { guesser: "google/gemini-3.8-flash", answerer: FREE_PAIR.answerer }, some)).toEqual({ beside: "connect", locked: true });
  });
  it("locks the free pair at 0 rounds or when the budget is gone", () => {
    expect(pickerState(false, FREE_PAIR, { ...some, available: true, gamesLeft: 0 })).toEqual({ beside: "connect", locked: true });
    expect(pickerState(false, FREE_PAIR, { ...some, available: false, gamesLeft: 3 })).toEqual({ beside: "connect", locked: true });
  });
  it("unlocks everything when connected", () => {
    expect(pickerState(true, paid, null, "ai", true)).toEqual({ beside: "connected", locked: false });
    expect(pickerState(true, FREE_PAIR, { connectEnabled: true, available: false, gamesLeft: 0, humanAvailable: false, humanGamesLeft: 0 })).toEqual({
      beside: "connected",
      locked: false,
    });
  });
  it("leaves the free pair playable while status loads", () => {
    expect(pickerState(false, FREE_PAIR, null, "ai", true)).toEqual({ beside: "none", locked: false });
    expect(pickerState(false, paid, null, "ai", true)).toEqual({ beside: "connect", locked: true });
  });
  it("holds a paid pair, without Connect, until it's known whether we're connected", () => {
    expect(pickerState(null, paid, some)).toEqual({ beside: "none", locked: true });
    expect(pickerState(null, FREE_PAIR, some)).toEqual({ beside: "rounds", locked: false });
  });
  it("in human mode, only Auto plays free and uses humanAvailable/humanGamesLeft independently of AI mode", () => {
    // Auto stays playable when human budget has rollover left even if AI global cap is exhausted.
    const onlyHuman: FreeStatus = { connectEnabled: true, available: false, gamesLeft: 0, humanAvailable: true, humanGamesLeft: 4 };
    expect(pickerState(false, autoHuman, onlyHuman, "human")).toEqual({ beside: "rounds", locked: false });
    expect(pickerState(false, autoHuman, null, "human", true)).toEqual({ beside: "none", locked: false });
    expect(pickerState(null, autoHuman, onlyHuman, "human")).toEqual({ beside: "rounds", locked: false });

    // Any concrete model (including Hydrogen) requires Connect when disconnected.
    expect(pickerState(false, FREE_PAIR, some, "human")).toEqual({ beside: "connect", locked: true });
    expect(pickerState(false, flashAnswers, some, "human")).toEqual({ beside: "connect", locked: true });
    expect(pickerState(null, flashAnswers, some, "human")).toEqual({ beside: "none", locked: true });

    // Auto locks when humanAvailable is false or humanGamesLeft is 0, even if AI status is still available.
    expect(pickerState(false, autoHuman, { connectEnabled: true, available: true, gamesLeft: 5, humanAvailable: false, humanGamesLeft: 5 }, "human")).toEqual({
      beside: "connect",
      locked: true,
    });
    expect(pickerState(false, autoHuman, { connectEnabled: true, available: true, gamesLeft: 5, humanAvailable: true, humanGamesLeft: 0 }, "human")).toEqual({
      beside: "connect",
      locked: true,
    });

    // Connected unlocks both Auto and concrete models regardless of free caps.
    expect(pickerState(true, flashAnswers, null, "human", true)).toEqual({ beside: "connected", locked: false });
    expect(pickerState(true, autoHuman, { connectEnabled: true, available: false, gamesLeft: 0, humanAvailable: false, humanGamesLeft: 0 }, "human")).toEqual({
      beside: "connected",
      locked: false,
    });
  });
});

describe("pickerState (connectEnabled: false)", () => {
  it("never asks for Connect, stays unlocked while loading, and ignores stale pair or session state", () => {
    expect(pickerState(null, paid, null, "ai")).toEqual({ beside: "none", locked: false });
    expect(pickerState(false, paid, null, "human")).toEqual({ beside: "none", locked: false });
    expect(pickerState(false, paid, someOff, "ai")).toEqual({ beside: "rounds", locked: false });
    expect(pickerState(true, paid, someOff, "ai")).toEqual({ beside: "rounds", locked: false });
    expect(pickerState(false, flashAnswers, someOff, "human")).toEqual({ beside: "rounds", locked: false });
    expect(pickerState(true, flashAnswers, someOff, "human")).toEqual({ beside: "rounds", locked: false });
  });

  it("shows exhausted and locks when visitor games or mode daily budget are spent", () => {
    expect(pickerState(false, FREE_PAIR, { ...someOff, gamesLeft: 0, humanGamesLeft: 0 }, "ai")).toEqual({ beside: "exhausted", locked: true });
    expect(pickerState(false, FREE_PAIR, { ...someOff, available: false, gamesLeft: 0 }, "ai")).toEqual({ beside: "exhausted", locked: true });
    expect(pickerState(false, autoHuman, { ...someOff, available: false, gamesLeft: 0, humanAvailable: true, humanGamesLeft: 3 }, "human")).toEqual({
      beside: "rounds",
      locked: false,
    });
    expect(pickerState(false, autoHuman, { ...someOff, humanAvailable: false, humanGamesLeft: 0 }, "human")).toEqual({
      beside: "exhausted",
      locked: true,
    });
    expect(pickerState(true, paid, { ...someOff, available: false, gamesLeft: 0 }, "ai")).toEqual({
      beside: "exhausted",
      locked: true,
    });
    expect(keyNote({ connected: true, error: "key_out_of_credit" }, "failed", "exhausted")).toBeNull();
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
