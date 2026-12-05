export type FreeStatus = {
  available: boolean;
  gamesLeft: number;
  humanAvailable: boolean;
  humanGamesLeft?: number;
};

export type PickerBeside = "rounds" | "exhausted" | "none";

export const EXHAUSTED_MESSAGE = "No free games left today. Back tomorrow.";

/** Free rounds left for display: 0 once the mode's daily budget is gone. */
export const roundsLeft = (free: FreeStatus | null, mode: "ai" | "human" = "ai") => {
  if (!free) return 0;
  return mode === "human"
    ? free.humanAvailable
      ? (free.humanGamesLeft ?? free.gamesLeft)
      : 0
    : free.available
      ? free.gamesLeft
      : 0;
};

/** Free games left is only worth showing once it gets low. */
export const LOW_ROUNDS_THRESHOLD = 3;

/** "2 free games left" once at or under the threshold, otherwise null. */
export const freeGamesLabel = (n: number) =>
  n >= 1 && n <= LOW_ROUNDS_THRESHOLD ? `${n} free ${n === 1 ? "game" : "games"} left` : null;

/**
 * Status under the controls, and whether starting/searching is locked.
 * Free status still loading counts as playable, so the box doesn't flash locked on load.
 */
export function pickerState(
  free: FreeStatus | null,
  mode: "ai" | "human" = "ai",
): { beside: PickerBeside; locked: boolean } {
  if (!free) return { beside: "none", locked: false };
  return roundsLeft(free, mode) > 0 ? { beside: "rounds", locked: false } : { beside: "exhausted", locked: true };
}
