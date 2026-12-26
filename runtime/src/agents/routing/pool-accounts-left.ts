/**
 * The one account rule for changes that take accounts out of pools: which
 * accounts would sit in no pool afterwards. Deleting a pool (`pool-users.ts`)
 * and taking an account out of one (`update_pool`, when asked and when
 * approved) both use it, so they always agree.
 *
 * Every read that fails throws, so a caller refuses instead of reading an
 * unreadable store as "no accounts".
 */

import { providerAccountSubject } from "../../canon/provider-account-subject.js";
import { loadConfig } from "../../config/config.js";
import { accountUseSubject } from "../auth-profiles/account-use-refusal.js";
import { isManagedInfrastructureCredential } from "../auth-profiles/credential-state.js";
import { listPoolMemberCandidates } from "../auth-profiles/pool-members.js";
import { ensureAuthProfileStore, getAuthStoreLoadError } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { providersStoreAvailable, readProviders } from "../providers/store.js";
import { AccountPoolListUnreadableError, listAccountPoolOrdersStrict } from "./pools-store.js";

export type AccountLeftUnpooled = { id: string; name: string };

const CONFIG_PROFILE_SUFFIX = ":config";

/** The account store, or a throw when it can't be read (a plain read gives an empty store then). */
export function readAuthStoreStrict(): AuthProfileStore {
  const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  const loadError = getAuthStoreLoadError();
  if (loadError) {
    throw new Error(`auth profile store unavailable: ${loadError.message}`);
  }
  return store;
}

function readConfiguredProviderIdsStrict(): Set<string> {
  if (!providersStoreAvailable()) {
    throw new Error("providers store unavailable");
  }
  const ids = new Set<string>();
  const add = (providerId: string) => {
    const raw = providerId.trim().toLowerCase();
    if (raw) {
      ids.add(raw);
      ids.add(normalizeProviderIdForAuth(raw));
    }
  };
  for (const row of readProviders()) {
    add(row.id);
  }
  for (const providerId of Object.keys(loadConfig().models?.providers ?? {})) {
    add(providerId);
  }
  return ids;
}

function configProfileProviderPrefix(profileId: string): string | undefined {
  if (!profileId.endsWith(CONFIG_PROFILE_SUFFIX)) {
    return undefined;
  }
  return profileId.slice(0, -CONFIG_PROFILE_SUFFIX.length).trim().toLowerCase() || undefined;
}

/**
 * The accounts a pool change would leave in no pool, in stored order. `next`
 * maps each changed pool to its new list, or to `null` when it is deleted.
 *
 * Counts every id that leaves its last pool and is in the auth store, whatever
 * state it is in (an expired token too) and including a router's own
 * connection, which could otherwise land in Default Pool once its copies go. A
 * sign-in held on a computer and a platform key never count. A
 * `<provider>:config` id counts while its provider is configured, switched off
 * or not, and so does any current pool-member candidate.
 */
export function listAccountsLeftUnpooled(next: ReadonlyMap<string, readonly string[] | null>): AccountLeftUnpooled[] {
  const before = new Set<string>();
  const after = new Set<string>();
  for (const pool of listAccountPoolOrdersStrict()) {
    const changed = next.get(pool.id);
    if (changed !== undefined) {
      pool.accountOrder.forEach((id) => before.add(id));
    }
    (changed === undefined ? pool.accountOrder : (changed ?? [])).forEach((id) => after.add(id));
  }
  const leaving = [...before].filter((id) => !after.has(id));
  if (leaving.length === 0) {
    return [];
  }

  const store = readAuthStoreStrict();
  const configuredProviderIds = leaving.some((id) => configProfileProviderPrefix(id) !== undefined)
    ? readConfiguredProviderIdsStrict()
    : undefined;
  const candidateIds = new Set(listPoolMemberCandidates({ store }).map((candidate) => candidate.id));
  const isAccount = (id: string): boolean => {
    const storedCred = store.profiles?.[id];
    if (storedCred) {
      return storedCred.type !== "machine" && !isManagedInfrastructureCredential(storedCred);
    }
    const configProvider = configProfileProviderPrefix(id);
    return (
      candidateIds.has(id) ||
      (configProvider !== undefined &&
        (configuredProviderIds?.has(configProvider) === true ||
          configuredProviderIds?.has(normalizeProviderIdForAuth(configProvider)) === true))
    );
  };
  return leaving.filter(isAccount).map((id) => ({
    id,
    name: store.profiles?.[id] ? accountUseSubject(store, id) : providerAccountSubject({ profileId: id }),
  }));
}

/** Why a pool's accounts weren't changed when it couldn't be read which of them would be left in no pool. */
export function formatPoolAccountsUnreadableMessage(poolName: string, error: unknown): string {
  return error instanceof AccountPoolListUnreadableError
    ? `Arc couldn't read ${error.poolName}'s saved account list, so ${poolName} wasn't changed.`
    : `Arc couldn't check which accounts would be left in no pool, so ${poolName} wasn't changed. Try again in a moment.`;
}
