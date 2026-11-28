export type FreeStatus = { available: boolean; gamesLeft: number };

/** Free rounds left for display: 0 once the daily budget is gone. */
export const roundsLeft = (free: FreeStatus | null) => (free?.available ? free.gamesLeft : 0);

/**
 * What sits beside the model dropdown, and whether the search box is locked.
 * Free status still loading counts as playable, so the box doesn't flash locked on load.
 */
export function pickerState(connected: boolean, isFree: boolean, free: FreeStatus | null): { beside: "rounds" | "connect" | "connected" | "none"; locked: boolean } {
  if (connected) return { beside: "connected", locked: false };
  if (isFree && !free) return { beside: "none", locked: false };
  if (isFree && roundsLeft(free) > 0) return { beside: "rounds", locked: false };
  return { beside: "connect", locked: true };
}
