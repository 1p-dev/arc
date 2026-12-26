/**
 * What is said when an account pool's Allowed harnesses setting leaves out the harness a chat or a job would run on.
 * One wording for a coding harness and for Arc itself, by the harnesses' names.
 */

import { harnessDisplayName } from "./index.js";
import { POOL_NATIVE_HARNESS_ID, type PoolHarnessId } from "./pool-harnesses.js";

/** How to lift it. */
export const POOL_HARNESS_NOT_ALLOWED_FIX = "Update the pool's Allowed harnesses setting or choose another pool.";

const nameOf = (id: PoolHarnessId): string => (id === POOL_NATIVE_HARNESS_ID ? "Arc" : harnessDisplayName(id));

/** Why, without the fix. */
export function poolHarnessNotAllowed(
  poolName: string,
  harness: PoolHarnessId,
  allowed: readonly PoolHarnessId[],
): string {
  const names = new Intl.ListFormat("en-GB", { type: "conjunction" }).format(allowed.map(nameOf));
  return `Account pool "${poolName}" does not allow ${nameOf(harness)} (it allows ${names}).`;
}
