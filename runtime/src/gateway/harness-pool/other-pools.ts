/**
 * Which accounts a harness's own list may not reach because they belong to another Account Pool (D-1214: one company's
 * coders never run on another's accounts). A project reaches accounts only through its pools, so an account kept in
 * another project's pool is one of these too.
 *
 * An account belongs elsewhere when it is in a named pool, and in neither Default Pool nor the pool the harness is bound
 * to. Before any pool fences (D-1207, `isPoolListFenced`, which a named binding always does) nothing does, as before
 * pools existed. When the pools cannot be read while they fence, every account reads as belonging elsewhere, so the
 * list fails closed.
 */

import { DEFAULT_ACCOUNT_POOL_ID, isPoolListFenced, listAccountPools } from "../../agents/routing/pools-store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("gateway/harness-pool");

/** Whether an account belongs to an Account Pool other than Default and `boundPoolId`, and to neither of those. */
export type BelongsElsewhere = (profileId: string) => boolean;

export function readAccountsOfOtherPools(boundPoolId?: string): BelongsElsewhere {
  try {
    // A harness bound to a named pool is fenced by that binding alone, whether or not Default's row exists yet.
    if (!isPoolListFenced(boundPoolId)) {
      return () => false;
    }
    const pools = listAccountPools();
    if (pools.length === 0) {
      // Fenced, yet no pool reads: the store is down, so nothing can be shown to be ours.
      return () => true;
    }
    const bound = boundPoolId?.trim().toLowerCase();
    const home = new Set<string>();
    const named = new Set<string>();
    for (const pool of pools) {
      const into = pool.isDefault || pool.id === DEFAULT_ACCOUNT_POOL_ID || pool.id === bound ? home : named;
      for (const profileId of pool.accountOrder) {
        into.add(profileId);
      }
    }
    return (profileId) => named.has(profileId) && !home.has(profileId);
  } catch (error) {
    log.warn(`evt=harness-pool-other-pools-unread error=${String(error)}`);
    return () => true;
  }
}
