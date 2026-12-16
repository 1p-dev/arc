/**
 * Shared post-write acknowledgement for operator account-pool mutations.
 *
 * When a fenced install loses `routing.db` (`isRoutingStorePoolsLost()`),
 * clearing the lock without first recording every pre-loss account in
 * `accountPoolRecoveryHeldOut` (`markPoolsRecoveredAfterLoss`) would let the
 * next `reconcileAccountPoolMembership()` seed pre-loss named-pool accounts
 * into Default Pool. Every operator pool write — both `pools.*` RPCs and
 * approved `pool-assign` confirmation cards — finishes through this helper so
 * no write path can clear the lock without holding pre-loss accounts out.
 */

import { isPoolMembershipCandidate, listPoolMemberCandidates } from "../auth-profiles/pool-members.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { acknowledgeOperatorPoolsWrite, isRoutingStorePoolsLost } from "./pool-fence-seen.js";
import { markPoolsRecoveredAfterLoss, prunePoolRecoveryHeldOut } from "./pool-membership.js";

function safeReadAuthStore(): AuthProfileStore | null {
  try {
    return ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  } catch {
    return null;
  }
}

function collectExistingAccountIds(store: AuthProfileStore | null): string[] {
  const ids = new Set<string>();
  if (store?.profiles) {
    for (const id of Object.keys(store.profiles)) {
      if (isPoolMembershipCandidate(store, id)) {
        ids.add(id);
      }
    }
  }
  try {
    for (const candidate of listPoolMemberCandidates({ store: store ?? undefined })) {
      ids.add(candidate.id);
    }
  } catch {
    // Fall back to auth-store profile IDs if onboard status cannot be read.
  }
  return [...ids];
}

export function finishOperatorPoolsWrite(store?: AuthProfileStore | null): void {
  if (isRoutingStorePoolsLost()) {
    const resolvedStore = store !== undefined ? store : safeReadAuthStore();
    markPoolsRecoveredAfterLoss(collectExistingAccountIds(resolvedStore));
  } else {
    prunePoolRecoveryHeldOut();
  }
  acknowledgeOperatorPoolsWrite();
}
