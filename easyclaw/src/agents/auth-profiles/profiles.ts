import { normalizeStringEntries } from "../../shared/string-normalization.js";
import { normalizeSecretInput } from "../../utils/normalize-secret-input.js";
import {
  isVaultBackedOAuthCredential,
  resolveOAuthCredential,
  rotateOAuthCredential,
  storeOAuthCredential,
} from "../../vault/oauth-credentials.js";
import { storeProviderVaultCredential } from "../../vault/provider-credentials.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../provider-id.js";
import {
  chooseOAuthProfileId,
  readStoredAccounts,
  type OAuthAccountIdentity,
  type StoredProviderAccount,
} from "./accounts.js";
import { publishAuthProfileCredentialUpdate } from "./runtime-credential-updates.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  resolveAuthProfileStoreIdentity,
  saveAuthProfileStore,
  updateAuthProfileStoreWithLock,
} from "./store.js";
import type {
  AuthProfileCredential,
  AuthProfileStore,
  OAuthCredential,
  ResolvedOAuthCredential,
} from "./types.js";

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

function clearTransientProfileFailureState(store: AuthProfileStore, profileId: string): void {
  const failureState = store.usageStats?.[profileId];
  if (!failureState) return;
  store.usageStats![profileId] = {
    ...failureState,
    errorCount: 0,
    cooldownUntil: undefined,
    disabledUntil: undefined,
    disabledReason: undefined,
    failureCounts: undefined,
  };
}

function resolveInlineOAuthCredential(
  credential: AuthProfileCredential, // secret-scan-ok: credential shape only
): ResolvedOAuthCredential | undefined {
  if (
    credential.type !== "oauth" ||
    typeof credential.access !== "string" ||
    !credential.access.trim() ||
    typeof credential.refresh !== "string" ||
    !credential.refresh.trim()
  ) {
    return undefined;
  }
  return {
    ...credential,
    access: credential.access,
    refresh: credential.refresh,
  };
}

function publishPersistedOAuthCredential(params: {
  agentDir?: string;
  profileId: string;
  credential: ResolvedOAuthCredential; // secret-scan-ok: in-process runtime value
  storedCredential: AuthProfileCredential; // secret-scan-ok: credential shape only
}): void {
  // A run may start after the write but before the plugin's later SIGUSR2.
  // Clear frozen snapshots in the same synchronous post-save section so that
  // run sees the durable credential even when it was not present for the event.
  clearRuntimeAuthProfileStoreSnapshots();
  publishAuthProfileCredentialUpdate({
    storeIdentity: resolveAuthProfileStoreIdentity(params.agentDir),
    profileId: params.profileId,
    credential: params.credential, // secret-scan-ok: in-process runtime event
    storedCredential: params.storedCredential, // secret-scan-ok: post-persist value
  });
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
  clearTransientProfileFailureState(store, params.profileId);
  saveAuthProfileStore(store, params.agentDir);
  const runtimeCredential = resolveInlineOAuthCredential(credential); // secret-scan-ok
  if (runtimeCredential) {
    publishPersistedOAuthCredential({
      agentDir: params.agentDir,
      profileId: params.profileId,
      credential: runtimeCredential, // secret-scan-ok: in-process runtime event
      storedCredential: credential,
    });
  }
}

/** Resolve one stored OAuth profile through its native vault reference.
 *
 * Provider-facing plugin code uses this narrow wrapper instead of importing
 * vault internals. The returned material is runtime-only and must never be
 * persisted outside the auth-profile writer.
 */
export async function resolveOAuthProfileCredential(params: {
  profileId: string;
  credential: OAuthCredential; // secret-scan-ok
}): Promise<ResolvedOAuthCredential> {
  return await resolveOAuthCredential(params);
}

function profileLabel(profileId: string, provider: string): string {
  const prefix = `${provider.trim().toLowerCase()}:`;
  const normalized = profileId.trim();
  return normalized.toLowerCase().startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
}

/** Persist newly supplied provider material in the vault before writing its auth profile. */
export async function upsertAuthProfileVaultBacked(params: {
  profileId: string;
  credential: AuthProfileCredential; // secret-scan-ok
  agentDir?: string;
}): Promise<AuthProfileCredential> {
  let credential = params.credential; // secret-scan-ok
  const runtimeCredential = resolveInlineOAuthCredential(credential); // secret-scan-ok
  if (credential.type === "oauth" && credential.access?.trim() && credential.refresh?.trim()) {
    credential = (
      await storeOAuthCredential({
        profileId: params.profileId,
        credential,
        metadata: {
          vaultCutover: "easy-vault-v1",
          vaultCutoverMode: "secure",
          vaultManaged: "auth-profile-write-v1",
        },
      })
    ).credential;
  } else if (credential.type === "api_key" && credential.key?.trim()) {
    const stored = await storeProviderVaultCredential({
      provider: credential.provider,
      label: profileLabel(params.profileId, credential.provider),
      value: credential.key,
      credentialType: "api_key",
    });
    const { key: _key, ...publicCredential } = credential;
    credential = {
      ...publicCredential,
      keyRef: stored.ref,
      metadata: {
        ...credential.metadata,
        vaultCutover: "easy-vault-v1",
        vaultCutoverMode: "secure",
        vaultMigrationSource: stored.sourceId,
        vaultManaged: "auth-profile-write-v1",
      },
    };
  } else if (credential.type === "token" && credential.token?.trim()) {
    const stored = await storeProviderVaultCredential({
      provider: credential.provider,
      label: profileLabel(params.profileId, credential.provider),
      value: credential.token,
      credentialType: "token",
    });
    const { token: _token, ...publicCredential } = credential;
    credential = {
      ...publicCredential,
      tokenRef: stored.ref,
      metadata: {
        ...credential.metadata,
        vaultCutover: "easy-vault-v1",
        vaultCutoverMode: "secure",
        vaultMigrationSource: stored.sourceId,
        vaultManaged: "auth-profile-write-v1",
      },
    };
  }
  const updated = await upsertAuthProfileWithLockInternal({
    ...params,
    credential,
    runtimeCredential,
  });
  if (!updated) {
    throw new Error(`Unable to update auth profile ${params.profileId}`);
  }
  return credential;
}

export type UpsertOAuthAccountProfileResult = {
  profileId: string;
  credential: OAuthCredential; // secret-scan-ok: persisted public credential
  store: AuthProfileStore;
};

function optionalCredentialString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function accountUpdateForOAuthCredential(
  credential: OAuthCredential, // secret-scan-ok: identity fields only
  update?: StoredProviderAccount,
): StoredProviderAccount | undefined {
  const email = optionalCredentialString(credential.email);
  const accountId =
    optionalCredentialString(credential.accountId) ??
    optionalCredentialString(credential.projectId);
  const userId = optionalCredentialString(credential.userId);
  const accountUserId = optionalCredentialString(credential.accountUserId);
  if (!update && !email && !accountId && !userId && !accountUserId) {
    return undefined;
  }
  return mergeStoredProviderAccount(
    {
      provider: credential.provider,
      profileSource: "oauth",
      ...(email ? { email } : {}),
      ...(accountId ? { accountId } : {}),
      ...(userId ? { userId } : {}),
      ...(accountUserId ? { accountUserId } : {}),
    },
    update ?? {},
  );
}

/**
 * Select an OAuth account's profile id and persist its vault credential under
 * the same auth-store lock. This makes "choose a free slot, then write" atomic
 * across concurrent connects and never replaces an occupied unproven slot.
 */
export async function upsertOAuthAccountProfileVaultBacked(params: {
  preferredProfileId?: string;
  credential: OAuthCredential; // secret-scan-ok
  account?: StoredProviderAccount;
  /** Replace mutable provider snapshot fields while preserving stable identity. */
  replaceAccountMetadata?: boolean;
  agentDir?: string;
}): Promise<UpsertOAuthAccountProfileResult> {
  const runtimeCredential = resolveInlineOAuthCredential(params.credential);
  const accountUpdate = accountUpdateForOAuthCredential(params.credential, params.account);
  const identity: OAuthAccountIdentity | undefined = accountUpdate
    ? {
        email: accountUpdate.email,
        accountId: accountUpdate.accountId,
        userId: accountUpdate.userId,
        accountUserId: accountUpdate.accountUserId,
      }
    : undefined;
  let selectedProfileId: string | undefined;
  let persistedCredential: OAuthCredential | undefined;

  const updated = await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: async (store) => {
      selectedProfileId = chooseOAuthProfileId({
        provider: params.credential.provider,
        account: identity,
        preferredProfileId: params.preferredProfileId,
        store,
      });

      persistedCredential = params.credential;
      if (runtimeCredential) {
        persistedCredential = (
          await storeOAuthCredential({
            profileId: selectedProfileId,
            credential: params.credential,
            metadata: {
              vaultCutover: "easy-vault-v1",
              vaultCutoverMode: "secure",
              vaultManaged: "auth-profile-write-v1",
            },
          })
        ).credential;
      }

      applyAuthProfileUpdate(store, selectedProfileId, persistedCredential);
      if (accountUpdate) {
        const accounts = readStoredAccounts(store);
        const currentAccount = params.replaceAccountMetadata
          ? withoutRefreshableAccountMetadata(accounts[selectedProfileId])
          : accounts[selectedProfileId];
        (store as AuthProfileStore & { accounts: Record<string, StoredProviderAccount> }).accounts =
          {
            ...accounts,
            [selectedProfileId]: mergeStoredProviderAccount(currentAccount, accountUpdate),
          };
      }
      return true;
    },
    onSavedSync: (savedStore) => {
      if (!runtimeCredential || !selectedProfileId) {
        return;
      }
      const storedCredential = savedStore.profiles[selectedProfileId]; // secret-scan-ok
      if (!storedCredential) {
        return;
      }
      publishPersistedOAuthCredential({
        agentDir: params.agentDir,
        profileId: selectedProfileId,
        credential: runtimeCredential,
        storedCredential,
      });
    },
  });

  if (!updated || !selectedProfileId || !persistedCredential) {
    throw new Error(`Unable to update OAuth auth profile for ${params.credential.provider}`);
  }
  return {
    profileId: selectedProfileId,
    credential: persistedCredential,
    store: updated,
  };
}

export async function upsertAuthProfileWithLock(params: {
  profileId: string;
  credential: AuthProfileCredential; // secret-scan-ok: credential shape only
  agentDir?: string;
}): Promise<AuthProfileStore | null> {
  return await upsertAuthProfileWithLockInternal(params);
}

function definedRecordEntries(source: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(source).filter(([, value]) => value !== undefined));
}

function mergeStoredProviderAccount(
  current: StoredProviderAccount | undefined,
  update: StoredProviderAccount,
): StoredProviderAccount {
  const { details, ...topLevel } = update;
  const merged = {
    ...(current ?? {}),
    ...definedRecordEntries(topLevel),
  } as StoredProviderAccount;
  if (details !== undefined) {
    const mergedDetails = {
      ...(current?.details ?? {}),
      ...definedRecordEntries(details),
    };
    if (Object.keys(mergedDetails).length > 0) {
      merged.details = mergedDetails;
    }
  }
  return merged;
}

/**
 * Preserve stable identity and unknown extension fields while discarding the
 * provider snapshot fields that a fresh authoritative response replaces. This
 * lets a downgrade clear an absent rate tier/details without losing an account
 * id when the provider temporarily omits it.
 */
function withoutRefreshableAccountMetadata(
  current: StoredProviderAccount | undefined,
): StoredProviderAccount | undefined {
  if (!current) return undefined;
  const {
    name: _name,
    plan: _plan,
    planLabel: _planLabel,
    rateTier: _rateTier,
    orgName: _orgName,
    fetchedAt: _fetchedAt,
    credentialExpiresAt: _credentialExpiresAt,
    tokenFingerprint: _tokenFingerprint,
    details: _details,
    ...stable
  } = current;
  return stable;
}

/**
 * Update non-secret account metadata without rewriting the store outside its
 * lock. When `expectedOAuthCredential` is supplied, resolve and compare the
 * current access token and expiry while holding that same lock so metadata
 * fetched with an older credential can never overwrite a newer rotation.
 */
export async function upsertAuthProfileAccount(params: {
  profileId: string;
  account: StoredProviderAccount;
  /** Replace mutable provider snapshot fields while preserving stable identity. */
  replaceAccountMetadata?: boolean;
  expectedOAuthCredential?: {
    access: string; // secret-scan-ok: in-process compare-and-set value
    expires: number;
  };
  agentDir?: string;
}): Promise<AuthProfileStore | null> {
  let upserted = false;
  const updated = await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: async (store) => {
      const credential = store.profiles[params.profileId]; // secret-scan-ok: stored shape
      if (!credential) {
        return false;
      }
      if (params.expectedOAuthCredential !== undefined) {
        if (credential.type !== "oauth") {
          return false;
        }
        let resolved: ResolvedOAuthCredential;
        try {
          resolved = await resolveOAuthCredential({
            profileId: params.profileId,
            credential,
          });
        } catch {
          return false;
        }
        if (
          resolved.access !== params.expectedOAuthCredential.access ||
          resolved.expires !== params.expectedOAuthCredential.expires
        ) {
          return false;
        }
      }
      const accounts = readStoredAccounts(store);
      const currentAccount = params.replaceAccountMetadata
        ? withoutRefreshableAccountMetadata(accounts[params.profileId])
        : accounts[params.profileId];
      const nextAccounts = {
        ...accounts,
        [params.profileId]: mergeStoredProviderAccount(currentAccount, params.account),
      };
      (store as AuthProfileStore & { accounts: Record<string, StoredProviderAccount> }).accounts =
        nextAccounts;
      upserted = true;
      return true;
    },
  });
  return upserted ? updated : null;
}

async function upsertAuthProfileWithLockInternal(params: {
  profileId: string;
  credential: AuthProfileCredential;
  runtimeCredential?: ResolvedOAuthCredential; // secret-scan-ok: in-process runtime value
  agentDir?: string;
}): Promise<AuthProfileStore | null> {
  const runtimeCredential =
    params.runtimeCredential ?? resolveInlineOAuthCredential(params.credential);
  return await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      applyAuthProfileUpdate(store, params.profileId, params.credential);
      return true;
    },
    onSavedSync: (savedStore) => {
      const storedCredential = savedStore.profiles[params.profileId]; // secret-scan-ok
      if (!runtimeCredential || !storedCredential) {
        return;
      }
      publishPersistedOAuthCredential({
        agentDir: params.agentDir,
        profileId: params.profileId,
        credential: runtimeCredential, // secret-scan-ok: in-process runtime event
        storedCredential,
      });
    },
  });
}

function applyAuthProfileUpdate(
  store: AuthProfileStore,
  profileId: string,
  credential: AuthProfileCredential, // secret-scan-ok: credential shape only
): void {
  const isNew = !(profileId in store.profiles);
  store.profiles[profileId] = credential;
  if (isNew) {
    appendNewProfileToExplicitOrder(store, profileId, credential.provider);
  }
  // A deliberate reconnect lifts the operator's removal of this slot.
  delete store.externalCliRemoved?.[profileId];
  clearTransientProfileFailureState(store, profileId);
}

export type OAuthRefreshUpdate = {
  access: string;
  refresh: string;
  expires: number;
  [key: string]: unknown;
};

export type RefreshOAuthProfileResult =
  | { status: "updated"; store: AuthProfileStore; credential: OAuthCredential } // secret-scan-ok: type only
  | { status: "exchange_failed"; error: unknown }
  | {
      status: "profile_not_found" | "provider_mismatch" | "store_unavailable";
    };

/** Keep provider I/O well inside AUTH_STORE_LOCK_OPTIONS.stale (30 seconds). */
export const OAUTH_REFRESH_EXCHANGE_TIMEOUT_MS = 20_000;

async function exchangeOAuthCredentialWithTimeout(params: {
  credential: ResolvedOAuthCredential; // secret-scan-ok: type only
  exchange: (
    credential: Readonly<ResolvedOAuthCredential>, // secret-scan-ok: type only
    signal: AbortSignal,
  ) => Promise<OAuthRefreshUpdate>;
}): Promise<OAuthRefreshUpdate> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(
        `OAuth token exchange timed out after ${OAUTH_REFRESH_EXCHANGE_TIMEOUT_MS}ms`,
      );
      reject(error);
      controller.abort(error);
    }, OAUTH_REFRESH_EXCHANGE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      params.exchange(structuredClone(params.credential), controller.signal),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Refresh one OAuth credential while holding the canonical auth-store lock.
 *
 * The provider exchange runs under the same lock as the canonical no-CLI-sync
 * read and metadata-preserving write. This is required for providers that rotate
 * one-time refresh tokens: a post-exchange compare-and-swap can discard the only
 * usable rotated token. The write clears transient failure state for this profile
 * only while preserving its usage-meter cooldown and every unrelated store key.
 */
export async function refreshOAuthProfileWithLock(params: {
  profileId: string;
  provider: string;
  exchange: (
    credential: Readonly<ResolvedOAuthCredential>, // secret-scan-ok: type only
    signal: AbortSignal,
  ) => Promise<OAuthRefreshUpdate>;
  agentDir?: string;
}): Promise<RefreshOAuthProfileResult> {
  const result: {
    status: RefreshOAuthProfileResult["status"];
    credential?: ResolvedOAuthCredential;
    error?: unknown;
  } = {
    status: "store_unavailable",
  };
  const updatedStore = await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    loadMode: "canonical-no-external-sync",
    updater: async (store) => {
      const current = store.profiles[params.profileId];
      if (!current || current.type !== "oauth") {
        result.status = "profile_not_found";
        return false;
      }
      if (
        normalizeProviderIdForAuth(current.provider) !== normalizeProviderIdForAuth(params.provider)
      ) {
        result.status = "provider_mismatch";
        return false;
      }

      let resolvedCurrent: ResolvedOAuthCredential;
      try {
        resolvedCurrent = await resolveOAuthCredential({
          profileId: params.profileId,
          credential: current,
        });
      } catch (error) {
        result.status = "exchange_failed";
        result.error = error;
        return false;
      }

      let refreshed: OAuthRefreshUpdate;
      try {
        refreshed = await exchangeOAuthCredentialWithTimeout({
          credential: resolvedCurrent, // secret-scan-ok
          exchange: params.exchange,
        });
      } catch (error) {
        result.status = "exchange_failed";
        result.error = error;
        return false;
      }
      if (
        typeof refreshed?.access !== "string" ||
        !refreshed.access.trim() ||
        typeof refreshed.refresh !== "string" ||
        !refreshed.refresh.trim() ||
        typeof refreshed.expires !== "number" ||
        !Number.isFinite(refreshed.expires) ||
        refreshed.expires <= 0
      ) {
        result.status = "exchange_failed";
        result.error = new Error("OAuth exchange returned an invalid credential update");
        return false;
      }

      const credential/* secret-scan-ok */ : ResolvedOAuthCredential = {
        // secret-scan-ok: runtime store value
        ...resolvedCurrent,
        ...refreshed,
        type: "oauth",
        provider: current.provider,
      };
      try {
        store.profiles[params.profileId] = isVaultBackedOAuthCredential(current)
          ? await rotateOAuthCredential({
              profileId: params.profileId,
              stored: current,
              credential,
            })
          : credential;
      } catch (error) {
        result.status = "exchange_failed";
        result.error = error;
        return false;
      }
      delete store.externalCliRemoved?.[params.profileId];

      clearTransientProfileFailureState(store, params.profileId);
      result.status = "updated";
      result.credential = credential;
      return true;
    },
    onSavedSync: (savedStore) => {
      const credential = result.credential; // secret-scan-ok: locked refresh result
      const storedCredential = savedStore.profiles[params.profileId]; // secret-scan-ok
      if (result.status !== "updated" || !credential || !storedCredential) {
        return;
      }
      publishPersistedOAuthCredential({
        agentDir: params.agentDir,
        profileId: params.profileId,
        credential, // secret-scan-ok: in-process runtime event
        storedCredential,
      });
    },
  });

  if (result.status === "exchange_failed") {
    return { status: "exchange_failed", error: result.error };
  }
  if (!updatedStore || result.status !== "updated") {
    return {
      status: result.status === "updated" ? "store_unavailable" : result.status,
    };
  }
  return { status: "updated", store: updatedStore, credential: result.credential! }; // secret-scan-ok: runtime result
}

export function listProfilesForProvider(store: AuthProfileStore, provider: string): string[] {
  const providerKey = normalizeProviderIdForAuth(provider);
  return Object.entries(store.profiles)
    .filter(([, cred]) => normalizeProviderIdForAuth(cred.provider) === providerKey)
    .map(([id]) => id);
}

export type DeletedAuthProfile = {
  profileId: string;
  provider: string;
  type: AuthProfileCredential["type"];
};

/** Delete one credential and every reference to it in one locked store update. */
export async function deleteAuthProfile(params: {
  profileId: string;
  agentDir?: string;
}): Promise<DeletedAuthProfile | null> {
  let deleted: DeletedAuthProfile | null = null;
  const updated = await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      const credential = store.profiles[params.profileId];
      if (!credential) {
        return false;
      }
      if (credential.type === "oauth") {
        const account = readStoredAccounts(store)[params.profileId];
        const rawAccountId = (credential as { accountId?: unknown }).accountId;
        const accountId =
          account?.accountId ?? (typeof rawAccountId === "string" ? rawAccountId : undefined);
        const email = account?.email ?? credential.email;
        store.externalCliRemoved = {
          ...store.externalCliRemoved,
          [params.profileId]: {
            ...(accountId ? { accountId } : {}),
            ...(account?.userId ? { userId: account.userId } : {}),
            ...(account?.accountUserId ? { accountUserId: account.accountUserId } : {}),
            ...(email ? { email } : {}),
            removedAt: Date.now(),
          },
        };
      }
      deleted = {
        profileId: params.profileId,
        provider: credential.provider,
        type: credential.type,
      };
      delete store.profiles[params.profileId];
      return true;
    },
  });
  return updated ? deleted : null;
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
                ...(accounts?.userId ? { userId: accounts.userId } : {}),
                ...(accounts?.accountUserId ? { accountUserId: accounts.accountUserId } : {}),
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
