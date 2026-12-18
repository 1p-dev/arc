/**
 * The placer's stop point (`auth.placement.stopPercentLeft`): an account takes no new session once a counted usage
 * window has less than this percentage left, unless its provider names an earlier stop for its plan (a Claude Pro stops
 * at 75% used). One owner for its bounds, read by the placer's wiring and by the config writers' agent guard
 * (`placement-stop-guard.ts`). Same bounds and default as the machine quota hold (`harnesses/quota-hold.ts`), on the
 * operator's word that spare room is not to be kept (D-1216, D-1217).
 */

/** Default stop: a counted window with 3% or less left takes no new session. */
export const DEFAULT_PLACEMENT_STOP_PERCENT_LEFT = 3;
/** Upper bound on the operator's stop (0 uses an account to its limit). */
export const MAX_PLACEMENT_STOP_PERCENT_LEFT = 50;

/** An integer from 0 to the upper bound, or undefined for anything else. */
export function normalizePlacementStopPercentLeft(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return undefined;
  }
  if (value < 0 || value > MAX_PLACEMENT_STOP_PERCENT_LEFT) {
    return undefined;
  }
  return value;
}

/** The percent used at which an account with the operator's stop takes no new session. */
export function placementStopUsedPercent(stopPercentLeft: number | undefined): number {
  return 100 - (normalizePlacementStopPercentLeft(stopPercentLeft) ?? DEFAULT_PLACEMENT_STOP_PERCENT_LEFT);
}
