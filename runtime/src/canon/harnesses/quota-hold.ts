/**
 * The quota hold of a machine-signed-in harness (Antigravity): a start waits while the machine's quota for the
 * start's model group has less than this percentage left. One owner for its bounds, read by the gateway's store and
 * methods and by the `harness-binding` card that asks the operator to change it.
 */

/** Default hold threshold (% remaining on either 5h or weekly bucket of the start's model group). */
export const DEFAULT_MACHINE_QUOTA_HOLD_PERCENT = 10;
/** Upper bound on operator-configured hold percentage (0 disables the hold). */
export const MAX_MACHINE_QUOTA_HOLD_PERCENT = 50;

/** An integer from 0 to the upper bound, or undefined for anything else. */
export function normalizeQuotaHoldPercent(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return undefined;
  }
  if (value < 0 || value > MAX_MACHINE_QUOTA_HOLD_PERCENT) {
    return undefined;
  }
  return value;
}
