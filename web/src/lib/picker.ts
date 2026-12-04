import { AUTO_ANSWERER, isFreePair, type Pair } from "../../../src/engine/models";

export type FreeStatus = {
  available: boolean;
  gamesLeft: number;
  humanAvailable: boolean;
  humanGamesLeft: number;
};

/** Free rounds left for display: 0 once the mode's daily budget is gone. */
export const roundsLeft = (free: FreeStatus | null, mode: "ai" | "human" = "ai") => {
  if (!free) return 0;
  return mode === "human" ? (free.humanAvailable ? free.humanGamesLeft : 0) : free.available ? free.gamesLeft : 0;
};

/** "1 round left", "3 rounds left". */
export const roundsLabel = (n: number) => `${n} ${n === 1 ? "round" : "rounds"} left`;

/**
 * What sits beside the model dropdowns, and whether starting/searching is locked.
 * In AI vs AI, only the exact free pair plays without a key.
 * In You vs AI, only the Auto answerer plays without a key.
 * Free status still loading counts as playable, so the box doesn't flash locked on load.
 * `connected` is null until the server has said; a paid pick then waits, without a Connect button.
 */
export function pickerState(
  connected: boolean | null,
  pair: Pair,
  free: FreeStatus | null,
  mode: "ai" | "human" = "ai",
): { beside: "rounds" | "connect" | "connected" | "none"; locked: boolean } {
  const isFree = mode === "human" ? pair.answerer === AUTO_ANSWERER : isFreePair(pair);
  if (connected) return { beside: "connected", locked: false };
  if (connected === null && !isFree) return { beside: "none", locked: true };
  if (isFree && !free) return { beside: "none", locked: false };
  if (isFree && roundsLeft(free, mode) > 0) return { beside: "rounds", locked: false };
  return { beside: "connect", locked: true };
}

type KeyAuth = { connected: boolean; error?: "key_invalid" | "key_out_of_credit" } | null;

/**
 * Whether the player's key can pay for games: null until the server has said.
 * An out-of-credit key counts as disconnected; an invalid one already comes back disconnected.
 */
export const keyWorks = (auth: KeyAuth): boolean | null => (auth ? auth.connected && !auth.error : null);

export type KeyNote = "needs_limit" | "out_of_credit" | "failed";

/** The line between the model row and the search box, while Connect is showing. */
export function keyNote(auth: KeyAuth, connectError: "needs_limit" | "failed" | null, beside: ReturnType<typeof pickerState>["beside"]): KeyNote | null {
  if (beside !== "connect") return null;
  if (auth?.error === "key_out_of_credit") return "out_of_credit";
  return connectError;
}
