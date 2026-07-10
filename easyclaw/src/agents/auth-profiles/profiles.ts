import { normalizeStringEntries } from "../../shared/string-normalization.js";
import { normalizeSecretInput } from "../../utils/normalize-secret-input.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../provider-id.js";
import { readStoredAccounts } from "./accounts.js";
import {
  ensureAuthProfileStore,
  saveAuthProfileStore,
  updateAuthProfileStoreWithLock,
} from "./store.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";

export function dedupeProfileIds(profileIds: string[]): string[] {
  return [...new Set(profileIds)];
}

export async function setAuthProfileOrder(params: {
  agentDir?: string;
  provider: string;
  order?: string[] | null;
}): Promise<AuthProfileStore | null> {
  const providerKey = normalizeProviderId(params.provider);
  const sanitized =
    params.order && Array.isArray(params.order) ? normalizeStringEntries(params.order) : [];
  const deduped = dedupeProfileIds(sanitized);

  return await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      store.order = store.order ?? {};
      if (deduped.length === 0) {
        if (!store.order[providerKey]) {
          return false;
        }
        delete store.order[providerKey];
        if (Object.keys(store.order).length === 0) {
          store.order = undefined;
        }
        return true;
      }
      store.order[providerKey] = deduped;
      return true;
    },
  });
}

/**
 * An explicit per-provider order list is the COMPLETE rotation candidate set
 * (resolveAuthProfileOrder deliberately never bypasses it), and the reorder
 * writers never re-sync it. So when a NEW profile is stored for a provider
 * that has an explicit order, append it -- otherwise connecting an account
 * silently strands it outside rotation and off the usage surfaces.
 */
export function appendNewProfileToExplicitOrder(
  store: AuthProfileStore,
  profileId: string,
  provider: string,
): boolean {
  if (!store.order) {
    return false;
  }
  const providerAuthKey = normalizeProviderIdForAuth(provider);
  let appended = false;
  for (const [key, list] of Object.entries(store.order)) {
    if (normalizeProviderIdForAuth(key) !== providerAuthKey) {
      continue;
    }
    if (Array.isArray(list) && !list.includes(profileId)) {
      list.push(profileId);
      appended = true;
    }
  }
  return appended;
}

export function upsertAuthProfile(params: {
  profileId: string;
  credential: AuthProfileCredential;
  agentDir?: string;
}): void {
  const credential =
    params.credential.type === "api_key"
      ? {
          ...params.credential,
          ...(typeof params.credential.key === "string"
            ? { key: normalizeSecretInput(params.credential.key) }
            : {}),
        }
      : params.credential.type === "token"
        ? { ...params.credential, token: normalizeSecretInput(params.credential.token) }
        : params.credential;
  const store = ensureAuthProfileStore(params.agentDir);
  const isNew = !(params.profileId in store.profiles);
  store.profiles[params.profileId] = credential;
  if (isNew) {
    appendNewProfileToExplicitOrder(store, params.profileId, credential.provider);
  }
  // A deliberate reconnect lifts the operator's removal of this slot.
  delete store.externalCliRemoved?.[params.profileId];
  saveAuthProfileStore(store, params.agentDir);
}

export async function upsertAuthProfileWithLock(params: {
  profileId: string;
  credential: AuthProfileCredential;
  agentDir?: string;
}): Promise<AuthProfileStore | null> {
  return await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      const isNew = !(params.profileId in store.profiles);
      store.profiles[params.profileId] = params.credential;
      if (isNew) {
        appendNewProfileToExplicitOrder(store, params.profileId, params.credential.provider);
      }
      // A deliberate reconnect lifts the operator's removal of this slot.
      delete store.externalCliRemoved?.[params.profileId];
      return true;
    },
  });
}

export function listProfilesForProvider(store: AuthProfileStore, provider: string): string[] {
  const providerKey = normalizeProviderIdForAuth(provider);
  return Object.entries(store.profiles)
    .filter(([, cred]) => normalizeProviderIdForAuth(cred.provider) === providerKey)
    .map(([id]) => id);
}

/**
 * Remove a provider entirely from the auth store: every account profile that
 * targets it (each `<provider>:<label>`), plus its failover order, last-good
 * pointer, and per-account usage state. Used by providers.delete so
 * "disconnect a provider" actually drops the credential, not just the
 * providers-store row -- otherwise hasAuthForProvider keeps seeing the key and
 * the provider still shows as "configured". Returns the removed profile ids.
 */
export async function deleteAuthProfilesForProvider(params: {
  provider: string;
  agentDir?: string;
}): Promise<string[]> {
  const providerKey = normalizeProviderIdForAuth(params.provider);
  const removed: string[] = [];
  await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      for (const [profileId, cred] of Object.entries(store.profiles)) {
        if (normalizeProviderIdForAuth(cred.provider) === providerKey) {
          // Record the removal so the external CLI sync cannot resurrect the
          // same account from the host CLI's login (see externalCliRemoved).
          if (cred.type === "oauth") {
            const accounts = readStoredAccounts(store)[profileId];
            const credAccountId = (cred as { accountId?: unknown }).accountId;
            const accountId =
              accounts?.accountId ??
              (typeof credAccountId === "string" ? credAccountId : undefined);
            const email = accounts?.email ?? cred.email;
            store.externalCliRemoved = {
              ...store.externalCliRemoved,
              [profileId]: {
                ...(accountId ? { accountId } : {}),
                ...(email ? { email } : {}),
                removedAt: Date.now(),
              },
            };
          }
          delete store.profiles[profileId];
          removed.push(profileId);
        }
      }
      let changed = removed.length > 0;
      // order / lastGood are keyed by provider id; different writers normalise
      // differently, so match any key that resolves to this provider.
      if (store.order) {
        for (const key of Object.keys(store.order)) {
          if (normalizeProviderIdForAuth(key) === providerKey) {
            delete store.order[key];
            changed = true;
          }
        }
        if (Object.keys(store.order).length === 0) {
          store.order = undefined;
        }
      }
      if (store.lastGood) {
        for (const key of Object.keys(store.lastGood)) {
          if (normalizeProviderIdForAuth(key) === providerKey) {
            delete store.lastGood[key];
            changed = true;
          }
        }
        if (Object.keys(store.lastGood).length === 0) {
          store.lastGood = undefined;
        }
      }
      // usageStats is keyed by profileId -- drop the accounts we just removed.
      if (store.usageStats) {
        for (const profileId of removed) {
          if (profileId in store.usageStats) {
            delete store.usageStats[profileId];
            changed = true;
          }
        }
        if (Object.keys(store.usageStats).length === 0) {
          store.usageStats = undefined;
        }
      }
      return changed;
    },
  });
  return removed;
}

export async function markAuthProfileGood(params: {
  store: AuthProfileStore;
  provider: string;
  profileId: string;
  agentDir?: string;
}): Promise<void> {
  const { store, provider, profileId, agentDir } = params;
  const updated = await updateAuthProfileStoreWithLock({
    agentDir,
    updater: (freshStore) => {
      const profile = freshStore.profiles[profileId];
      if (!profile || profile.provider !== provider) {
        return false;
      }
      freshStore.lastGood = { ...freshStore.lastGood, [provider]: profileId };
      return true;
    },
  });
  if (updated) {
    store.lastGood = updated.lastGood;
    return;
  }
  const profile = store.profiles[profileId];
  if (!profile || profile.provider !== provider) {
    return;
  }
  store.lastGood = { ...store.lastGood, [provider]: profileId };
  saveAuthProfileStore(store, agentDir);
}
