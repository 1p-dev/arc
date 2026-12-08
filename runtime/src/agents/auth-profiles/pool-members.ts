/**
 * The accounts that belong in account pools (D-1207): the Accounts page's own rows (`checkOnboardStatus`), stored and
 * config-defined alike, machine sign-ins included, without the ones the platform or a router owns. Env keys are left
 * out: they are a payer fallback (`isHardPoolFenceId`), not accounts anyone adds to a pool.
 */

import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import {
  reconcilePoolMembership,
  type PoolMemberCandidate,
  type PoolMembershipReconcileResult,
} from "../routing/pool-membership.js";
import { isRouterConnectionAccount } from "./account-use-refusal.js";
import { isManagedInfrastructureCredential, isPlatformOwnedProfile } from "./credential-state.js";
import { checkOnboardStatus } from "./onboard-status.js";
import { ensureAuthProfileStore, getAuthStoreLoadError, onAuthProfileStoreSnapshotsCleared } from "./store.js";
import type { AuthProfileStore } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

/**
 * Whether a stored or config-defined account may sit in a pool. Managed infrastructure (`player-one-voice:platform`)
 * and a router's connection (`cliproxy:default`, which its copies name in `via.connectionProfileId`) never do.
 */
export function isPoolMembershipCandidate(store: AuthProfileStore, profileId: string): boolean {
  const cred = store.profiles?.[profileId];
  if (!cred) {
    // Config-defined (`<provider>:config`): an operator's own entry.
    return true;
  }
  if (isManagedInfrastructureCredential(cred)) {
    return false;
  }
  return !isRouterConnectionAccount(store, profileId);
}

/** Every account that belongs in some pool, from the same rows the Accounts page lists. */
export function listPoolMemberCandidates(params?: {
  stateDir?: string;
  store?: AuthProfileStore;
}): PoolMemberCandidate[] {
  const store = params?.store ?? ensureAuthProfileStore();
  const rows = checkOnboardStatus(params?.stateDir ?? resolvePlayerOneStateDir()).providers;
  const out: PoolMemberCandidate[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.source === "env" || seen.has(row.id)) {
      continue;
    }
    if (row.source === "profile" && !store.profiles?.[row.id]) {
      continue;
    }
    if (!isPoolMembershipCandidate(store, row.id)) {
      continue;
    }
    seen.add(row.id);
    const cred = store.profiles?.[row.id];
    out.push({
      id: row.id,
      provider: normalizeProviderIdForAuth(row.provider),
      ...(cred && isVirtualAccountCredential(cred) ? { routerCopy: true } : {}),
      ...(cred && isPlatformOwnedProfile(row.id, cred) ? { platformOwned: true } : {}),
    });
  }
  return out;
}

const log = createSubsystemLogger("account-pools");

/**
 * Place every account that sits in no pool (the one-time seed on its first run): see `routing/pool-membership.ts`.
 * Never throws; a failure is logged and the accounts stay where they are (an account in no pool is not routable, so
 * this fails closed).
 */
export function reconcileAccountPoolMembership(params?: { stateDir?: string }): PoolMembershipReconcileResult {
  try {
    const candidates = listPoolMemberCandidates(params);
    const pruneStale = !getAuthStoreLoadError();
    const result = reconcilePoolMembership({ candidates, pruneStale });
    const pruned = result.pruned ?? [];
    if (result.seeded || result.placed.length > 0 || pruned.length > 0) {
      const action = result.seeded ? "seed" : result.placed.length > 0 ? "placed" : "pruned";
      const placedSummary =
        result.placed.length > 0 ? ` ${result.placed.map((p) => `${p.id}->${p.poolId}`).join(",")}` : "";
      const prunedSummary =
        pruned.length > 0 ? ` pruned=${pruned.length} ${pruned.map((p) => `${p.id}@${p.poolId}`).join(",")}` : "";
      log.info(`[account-pools] ${action} added=${result.placed.length}${placedSummary}${prunedSummary}`);
    }
    return result;
  } catch (err) {
    log.warn(`[account-pools] reconcile failed: ${String(err)}`);
    return { seeded: false, placed: [] };
  }
}

let scheduled: ReturnType<typeof setTimeout> | undefined;
let stopWatcher: (() => void) | undefined;

/** Reconcile shortly after account writes, coalescing a burst (a sync writes many) into one run. Starts once. */
export function startAccountPoolMembershipWatcher(): () => void {
  if (stopWatcher) {
    return stopWatcher;
  }
  const off = onAuthProfileStoreSnapshotsCleared(() => {
    if (scheduled) {
      return;
    }
    scheduled = setTimeout(() => {
      scheduled = undefined;
      reconcileAccountPoolMembership();
    }, 250);
    scheduled.unref?.();
  });
  stopWatcher = () => {
    off();
    stopWatcher = undefined;
    if (scheduled) {
      clearTimeout(scheduled);
      scheduled = undefined;
    }
  };
  return stopWatcher;
}
