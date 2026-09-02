/**
 * Operator disable state for one provider account (canon availability,
 * rulings 19/21): durable operator intent that this account is not to be
 * used, for a duration or permanently.
 *
 * Deliberately its OWN store key: never inside `usageStats` (whose resets
 * and expiry sweeps belong to failure bookkeeping and must not touch
 * operator intent), never inside the automatic ladder's
 * `disabledUntil`/`disabledReason` pair (whose active windows are immutable
 * and whose reason renders as a billing lockout), and never in the fault
 * overlay (which is ephemeral by design). PLAN §3.6 carries the verified
 * rationale for each of those "nevers".
 *
 * Lifted by: clearOperatorDisable (the button's re-enable), a deliberate
 * reconnect (`applyAuthProfileUpdate`, ruling 21), or account removal
 * (reference reconciliation). A timed disable also expires on its own —
 * expiry is read-side derivation (`resolveAccountAvailability`), never a
 * sweep.
 */

import type { OperatorDisable } from "../../canon/availability.js";
import { updateAuthProfileStoreWithLock } from "./store.js";

export function readOperatorDisable(
  store: { operatorDisabled?: Record<string, OperatorDisable> },
  profileId: string,
): OperatorDisable | undefined {
  return store.operatorDisabled?.[profileId];
}

/**
 * Disable one account. `durationMs` absent = permanent (standing until
 * explicitly re-enabled or the account is deliberately reconnected).
 * Returns false when the profile does not exist.
 */
export async function setOperatorDisable(params: {
  profileId: string;
  durationMs?: number;
  note?: string;
  agentDir?: string;
  now?: number;
}): Promise<boolean> {
  const now = params.now ?? Date.now();
  let found = false;
  await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      if (!(params.profileId in store.profiles)) {
        return false;
      }
      found = true;
      const entry: OperatorDisable = {
        setAt: now,
        ...(params.durationMs === undefined ? {} : { until: now + params.durationMs }),
        ...(params.note?.trim() ? { note: params.note.trim() } : {}),
      };
      store.operatorDisabled = { ...store.operatorDisabled, [params.profileId]: entry };
      return true;
    },
  });
  return found;
}

/** Re-enable one account. Returns false when no disable was standing. */
export async function clearOperatorDisable(params: {
  profileId: string;
  agentDir?: string;
}): Promise<boolean> {
  let cleared = false;
  await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      if (!store.operatorDisabled || !(params.profileId in store.operatorDisabled)) {
        return false;
      }
      cleared = true;
      delete store.operatorDisabled[params.profileId];
      if (Object.keys(store.operatorDisabled).length === 0) {
        store.operatorDisabled = undefined;
      }
      return true;
    },
  });
  return cleared;
}
