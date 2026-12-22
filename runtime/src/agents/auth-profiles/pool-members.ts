/**
 * The accounts that belong in account pools (D-1207, T-1214): the Accounts page's own rows (`checkOnboardStatus`),
 * stored and config-defined alike, without machine sign-ins (which belong to their machine, never a pool), managed
 * infrastructure or router connections. Env keys are left out: they are a payer fallback (`isHardPoolFenceId`), not
 * accounts anyone adds to a pool.
 */

import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../provider-id.js";
import {
  cleanupMachineSignInsFromPoolsOnce,
  reconcilePoolMembership,
  type MachineSignInPoolCleanupResult,
  type PoolMemberCandidate,
  type PoolMembershipReconcileResult,
} from "../routing/pool-membership.js";
import { isRouterConnectionAccount } from "./account-use-refusal.js";
import { isManagedInfrastructureCredential, isPlatformOwnedProfile } from "./credential-state.js";
import { checkOnboardStatus } from "./onboard-status.js";
import { ensureAuthProfileStore, onAuthProfileStoreSnapshotsCleared } from "./store.js";
import type { AuthProfileStore } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

/**
 * Whether a stored or config-defined account may sit in a pool. Machine sign-ins (`type: "machine"`), managed
 * infrastructure (`player-one-voice:platform`) and a router's connection (`cliproxy:default`, which its copies name in
 * `via.connectionProfileId`) never do.
 */
export function isPoolMembershipCandidate(store: AuthProfileStore, profileId: string): boolean {
  const cred = store.profiles?.[profileId];
  if (!cred) {
    // Config-defined (`<provider>:config`): an operator's own entry.
    return true;
  }
  if (cred.type === "machine" || isManagedInfrastructureCredential(cred)) {
    return false;
  }
  return !isRouterConnectionAccount(store, profileId);
}

/** Stored `type: "machine"` profile IDs in `store`: they belong to their machine, not to any account pool. */
export function listMachineSignInProfileIds(store: AuthProfileStore): string[] {
  const ids: string[] = [];
  for (const [id, cred] of Object.entries(store.profiles ?? {})) {
    if (cred?.type === "machine") {
      ids.push(id);
    }
  }
  return ids;
}

const removingProviders = resolveGlobalSingleton<Map<string, number>>(
  Symbol.for("player-one.agents.auth-profiles.pool-members.removing-providers"),
  () => new Map(),
);

function removalProviderKeys(providerIds: readonly string[]): string[] {
  const keys = new Set<string>();
  for (const raw of providerIds) {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) {
      continue;
    }
    keys.add(trimmed);
    const normalized = normalizeProviderId(trimmed);
    if (normalized) {
      keys.add(normalized);
    }
    const authNormalized = normalizeProviderIdForAuth(trimmed);
    if (authNormalized) {
      keys.add(authNormalized);
    }
  }
  return [...keys];
}

/**
 * Mark a provider's removal as in flight so concurrent pool reconciliation (such as the 250 ms
 * auth-store watcher firing after the auth profile is deleted but before `providers.db` drops
 * the row) never places a transient `<provider>:config` candidate into Default Pool.
 * Returns an idempotent release function; safe under nested or concurrent removals.
 */
export function beginProviderPoolRemoval(providerIds: readonly string[]): () => void {
  const keys = removalProviderKeys(providerIds);
  for (const key of keys) {
    removingProviders.set(key, (removingProviders.get(key) ?? 0) + 1);
  }
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    let cleared = false;
    for (const key of keys) {
      const next = (removingProviders.get(key) ?? 0) - 1;
      if (next <= 0) {
        removingProviders.delete(key);
        cleared = true;
      } else {
        removingProviders.set(key, next);
      }
    }
    // A connect of the same provider inside the window was skipped by every reconcile it caused: place it now, as an
    // account write would. Reconcile only adds, so a provider that is really gone places nothing. Only where account
    // writes reconcile at all (the gateway starts the watcher): elsewhere a release must not place accounts by itself.
    if (cleared && stopWatcher) {
      scheduleAccountPoolMembershipReconcile();
    }
  };
}

/** Whether `providerId` is currently mid-removal and must be skipped by pool reconciliation. */
export function isProviderBeingRemovedFromPools(providerId: string): boolean {
  if (removingProviders.size === 0) {
    return false;
  }
  return removalProviderKeys([providerId]).some((key) => (removingProviders.get(key) ?? 0) > 0);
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
    if (isProviderBeingRemovedFromPools(row.provider)) {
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
    const isVirtual = Boolean(cred && isVirtualAccountCredential(cred));
    const routerConnProvider =
      isVirtual && cred && isVirtualAccountCredential(cred)
        ? (store.profiles?.[cred.via.connectionProfileId]?.provider ??
          cred.via.connectionProfileId.split(":")[0] ??
          cred.via.adapter)
        : undefined;
    out.push({
      id: row.id,
      provider: normalizeProviderIdForAuth(row.provider),
      ...(isVirtual && cred && isVirtualAccountCredential(cred)
        ? {
            routerCopy: true,
            routerAdapter: cred.via.adapter,
            ...(routerConnProvider ? { routerConnectionProvider: routerConnProvider } : {}),
          }
        : {}),
      ...(cred && isPlatformOwnedProfile(row.id, cred) ? { platformOwned: true } : {}),
    });
  }
  return out;
}

const log = createSubsystemLogger("account-pools");

/**
 * One-time idempotent clean-up (T-1214): remove existing `type: "machine"` sign-ins from every account pool without
 * disconnecting them.
 */
export function cleanupMachineSignInsFromAccountPools(params?: {
  store?: AuthProfileStore;
  now?: number;
}): MachineSignInPoolCleanupResult {
  const store = params?.store ?? ensureAuthProfileStore();
  const result = cleanupMachineSignInsFromPoolsOnce({
    machineProfileIds: listMachineSignInProfileIds(store),
    ...(params?.now !== undefined ? { now: params.now } : {}),
  });
  if (result.removed.length > 0) {
    log.info(
      `[account-pools] removed machine sign-ins count=${result.removed.length} ${result.removed.map((r) => `${r.id}@${r.poolId}`).join(",")}`,
    );
  }
  return result;
}

/**
 * Place every account that sits in no pool (the one-time seed on its first run): see `routing/pool-membership.ts`.
 * Never throws; a failure is logged and the accounts stay where they are (an account in no pool is not routable, so
 * this fails closed).
 */
export function reconcileAccountPoolMembership(params?: { stateDir?: string }): PoolMembershipReconcileResult {
  try {
    const store = ensureAuthProfileStore();
    cleanupMachineSignInsFromAccountPools({ store });
    const result = reconcilePoolMembership({ candidates: listPoolMemberCandidates({ ...params, store }) });
    if (result.seeded || result.placed.length > 0) {
      log.info(
        `[account-pools] ${result.seeded ? "seed" : "placed"} added=${result.placed.length}` +
          (result.placed.length > 0 ? ` ${result.placed.map((p) => `${p.id}->${p.poolId}`).join(",")}` : ""),
      );
    }
    return result;
  } catch (err) {
    log.warn(`[account-pools] reconcile failed: ${String(err)}`);
    return { seeded: false, placed: [] };
  }
}

let scheduled: ReturnType<typeof setTimeout> | undefined;
let stopWatcher: (() => void) | undefined;

/** One reconcile shortly from now, coalescing a burst (a sync writes many) into one run. */
function scheduleAccountPoolMembershipReconcile(): void {
  if (scheduled) {
    return;
  }
  scheduled = setTimeout(() => {
    scheduled = undefined;
    reconcileAccountPoolMembership();
  }, 250);
  scheduled.unref?.();
}

/** Reconcile shortly after account writes, coalescing a burst (a sync writes many) into one run. Starts once. */
export function startAccountPoolMembershipWatcher(): () => void {
  if (stopWatcher) {
    return stopWatcher;
  }
  const off = onAuthProfileStoreSnapshotsCleared(scheduleAccountPoolMembershipReconcile);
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
