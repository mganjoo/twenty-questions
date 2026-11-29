import { isFreePair, type Pair } from "../../../src/engine/models";

export type FreeStatus = { available: boolean; gamesLeft: number };

/** Free rounds left for display: 0 once the daily budget is gone. */
export const roundsLeft = (free: FreeStatus | null) => (free?.available ? free.gamesLeft : 0);

/**
 * What sits beside the model dropdowns, and whether the search box is locked.
 * Only the exact free pair plays without a key.
 * Free status still loading counts as playable, so the box doesn't flash locked on load.
 * `connected` is null until the server has said; a paid pair then waits, without a Connect button.
 */
export function pickerState(connected: boolean | null, pair: Pair, free: FreeStatus | null): { beside: "rounds" | "connect" | "connected" | "none"; locked: boolean } {
  const isFree = isFreePair(pair);
  if (connected) return { beside: "connected", locked: false };
  if (connected === null && !isFree) return { beside: "none", locked: true };
  if (isFree && !free) return { beside: "none", locked: false };
  if (isFree && roundsLeft(free) > 0) return { beside: "rounds", locked: false };
  return { beside: "connect", locked: true };
}
