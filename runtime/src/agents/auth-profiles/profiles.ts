import { carryForwardOperatorMetadata } from "../../canon/account-name.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import { type Deadline, deadlineSignal } from "../../infra/timeout.js";
import { normalizeStringEntries } from "../../shared/string-normalization.js";
import { normalizeSecretInput } from "../../utils/normalize-secret-input.js";
import {
  isVaultBackedOAuthCredential,
  resolveOAuthCredential,
  rotateOAuthCredential,
  storeOAuthCredential,
} from "../../vault/oauth-credentials.js";
import { storeProviderVaultCredential } from "../../vault/provider-credentials.js";
import { isLocalStandInApiKey } from "../model-auth-markers.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../provider-id.js";
import type { RemovedAccountCause } from "../routing/removed-accounts.js";
import type { YesSource } from "./account-yes.js";
import {
  chooseOAuthProfileId,
  isRouterOwnedProfile,
  readStoredAccounts,
  type OAuthAccountIdentity,
  type StoredProviderAccount,
} from "./accounts.js";
import { isVirtualOrRouterDerivedProfile, virtualAccountProfilesOf } from "./adapter-sync.js";
import { log } from "./constants.js";
import {
  beginOAuthRefreshAttempt,
  resolveOAuthRefreshAttemptAuthority,
  type OAuthRefreshAttempt,
} from "./oauth-refresh-attempt.js";
import {
  clearOAuthRefreshCredentialTerminal,
  computeOAuthRefreshFailureState,
  hashOAuthRefreshCredential,
  markOAuthRefreshCredentialTerminal,
  resolveOAuthRefreshFailureGate,
  startOAuthRefreshOwner,
  type OAuthRefreshFailureScope,
} from "./oauth-refresh-failure.js";
import { announceOAuthTerminalTransition } from "./oauth-terminal-events.js";
import { announceOAuthTransientStreak } from "./oauth-transient-streak.js";
import { dedupeProfileIds } from "./provider-profiles.js";
import { writeNewAccountPlacements } from "./routability.js";
import { publishAuthProfileCredentialUpdate } from "./runtime-credential-updates.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  resolveAuthProfileStoreIdentity,
  updateAuthProfileStoreWithLock,
} from "./store.js";
import type { AuthProfileCredential, AuthProfileStore, OAuthCredential, ResolvedOAuthCredential } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

export async function setAuthProfileOrder(params: {
  agentDir?: string;
  provider: string;
  order?: string[] | null;
}): Promise<AuthProfileStore | null> {
  const providerKey = normalizeProviderId(params.provider);
  const sanitized = params.order && Array.isArray(params.order) ? normalizeStringEntries(params.order) : [];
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
export function appendNewProfileToExplicitOrder(store: AuthProfileStore, profileId: string, provider: string): boolean {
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
  if (!failureState) {
    return;
  }
  store.usageStats![profileId] = {
    ...failureState,
    errorCount: 0,
    cooldownUntil: undefined,
    disabledUntil: undefined,
    disabledReason: undefined,
    disabledCode: undefined,
    failureCounts: undefined,
    oauthRefreshFailure: undefined,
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

export async function upsertAuthProfile(params: {
  profileId: string;
  credential: AuthProfileCredential;
  agentDir?: string;
  /** The add is the operator's own: a new key's uses it switches on carry their yes (account-yes.ts). */
  yes?: YesSource;
}): Promise<AuthProfileStore | null> {
  const credential =
    params.credential.type === "api_key"
      ? {
          ...params.credential,
          ...(typeof params.credential.key === "string" ? { key: normalizeSecretInput(params.credential.key) } : {}),
        }
      : params.credential.type === "token"
        ? { ...params.credential, token: normalizeSecretInput(params.credential.token) }
        : params.credential;
  return await upsertAuthProfileWithLockInternal({
    ...params,
    credential,
    runtimeCredential: resolveInlineOAuthCredential(credential), // secret-scan-ok
  });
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

/**
 * Persist newly supplied provider material in the vault before writing its auth profile. A local server's stand-in key
 * is no secret and stays in the profile, where billing and routing recognize it as free.
 */
export async function upsertAuthProfileVaultBacked(params: {
  profileId: string;
  credential: AuthProfileCredential; // secret-scan-ok
  agentDir?: string;
  /** The add is the operator's own: a new key's uses it switches on carry their yes (account-yes.ts). */
  yes?: YesSource;
}): Promise<AuthProfileCredential> {
  let credential = params.credential; // secret-scan-ok
  const runtimeCredential = resolveInlineOAuthCredential(credential); // secret-scan-ok
  if (credential.type === "oauth" && credential.access?.trim() && credential.refresh?.trim()) {
    credential = (
      await storeOAuthCredential({
        profileId: params.profileId,
        credential,
        metadata: {
          vaultCutover: "player-one-vault-v1",
          vaultCutoverMode: "secure",
          vaultManaged: "auth-profile-write-v1",
        },
      })
    ).credential;
  } else if (credential.type === "api_key" && credential.key?.trim() && !isLocalStandInApiKey(credential.key)) {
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
        vaultCutover: "player-one-vault-v1",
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
        vaultCutover: "player-one-vault-v1",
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
  /**
   * True when allocation opened a row that did not exist before this write;
   * false when it rebound an existing one (the same account signing back in).
   * A reconnect needs the difference: landing on an EXISTING row other than
   * the one it started from means the browser signed in as another account
   * that is already connected, not that the origin was replaced.
   */
  created: boolean;
  /** True when a standing operator disable on this account was preserved. */
  accountStayedOff?: boolean;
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
  const accountId = optionalCredentialString(credential.accountId) ?? optionalCredentialString(credential.projectId);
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
  /**
   * Operator metadata for a row this write CREATES, and only then. The #485
   * name carry: a reconnect whose sign-in opened a new row takes the dead
   * origin's name. Decided here, under the lock that chose the row, because
   * the caller cannot know beforehand whether allocation will open a row or
   * rebind an existing one -- and an existing account must keep its own name.
   */
  newProfileMetadata?: Record<string, string>;
  /** Settles a row this write CREATES, its places say, inside the write: nothing reads the account before it is settled. */
  settleCreated?: (store: AuthProfileStore, profileId: string) => void;
  /** Preserve a standing operator disable on this account (used for non-operator sign-ins). */
  preserveOperatorDisable?: boolean;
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
  let created = false;
  let accountStayedOff = false;

  const updated = await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: async (store) => {
      selectedProfileId = chooseOAuthProfileId({
        provider: params.credential.provider,
        account: identity,
        preferredProfileId: params.preferredProfileId,
        store,
      });
      if (isRouterOwnedProfile(store, selectedProfileId)) {
        // chooseOAuthProfileId never picks one; refuse rather than overwrite a router's account.
        // The store's lock wrapper turns a throw into a plain failure; name the account here.
        log.warn(`evt=oauth_upsert_refused_router_account profile=${selectedProfileId}`);
        throw new Error(`refusing to write a direct sign-in over router account ${selectedProfileId}`);
      }
      created = !(selectedProfileId in store.profiles);

      persistedCredential =
        created && params.newProfileMetadata && Object.keys(params.newProfileMetadata).length > 0
          ? {
              ...params.credential,
              metadata: { ...params.credential.metadata, ...params.newProfileMetadata },
            }
          : params.credential;
      if (runtimeCredential) {
        persistedCredential = (
          await storeOAuthCredential({
            profileId: selectedProfileId,
            credential: persistedCredential, // secret-scan-ok: runtime value
            metadata: {
              vaultCutover: "player-one-vault-v1",
              vaultCutoverMode: "secure",
              vaultManaged: "auth-profile-write-v1",
            },
          })
        ).credential;
      }

      applyAuthProfileUpdate(
        store,
        selectedProfileId,
        persistedCredential,
        params.preserveOperatorDisable ? { preserveOperatorDisable: true } : undefined,
      );
      accountStayedOff =
        params.preserveOperatorDisable === true &&
        isOperatorDisableActive(store.operatorDisabled?.[selectedProfileId], Date.now());
      if (accountUpdate) {
        const accounts = readStoredAccounts(store);
        const currentAccount = params.replaceAccountMetadata
          ? withoutRefreshableAccountMetadata(accounts[selectedProfileId])
          : accounts[selectedProfileId];
        (store as AuthProfileStore & { accounts: Record<string, StoredProviderAccount> }).accounts = {
          ...accounts,
          [selectedProfileId]: mergeStoredProviderAccount(currentAccount, accountUpdate),
        };
      }
      if (created) {
        params.settleCreated?.(store, selectedProfileId);
      }
      return true;
    },
    onSavedSync: (savedStore) => {
      if (!selectedProfileId) {
        return;
      }
      // A sign-in replaces the credential, so the in-process terminal block
      // for the old one goes with it -- the same release the plain upsert
      // seam makes. The durable failure state was cleared in the write.
      clearOAuthRefreshCredentialTerminal({
        scope: {
          storeIdentity: resolveAuthProfileStoreIdentity(params.agentDir),
          profileId: selectedProfileId,
        },
      });
      if (!runtimeCredential) {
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
    created,
    ...(accountStayedOff ? { accountStayedOff: true } : {}),
  };
}

export async function upsertAuthProfileWithLock(params: {
  profileId: string;
  credential: AuthProfileCredential; // secret-scan-ok: credential shape only
  agentDir?: string;
  /** A NEW key's uses that can bill start off until the last step of adding confirms them (section 05). */
  holdBillingUses?: boolean;
  /** Every use of a NEW key waits for the operator's answer, one that cannot bill included. */
  holdEveryUse?: boolean;
  /** The add is the operator's own: a new key's uses it switches on carry their yes (account-yes.ts). */
  yes?: YesSource;
  /** Clear any operator-set ownerBilling on this profile (used when a non-operator replaces a key, A-1129-01). */
  clearOwnerBilling?: boolean;
  /** Called on the locked store before the write; what it returns is called after it, before the save. */
  aroundWrite?: (store: AuthProfileStore) => () => void;
  /** Preserve a standing operator disable on this account (used for non-operator connects). */
  preserveOperatorDisable?: boolean;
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
    ...current,
    ...definedRecordEntries(topLevel),
  } as StoredProviderAccount;
  if (details !== undefined) {
    const mergedDetails = {
      ...current?.details,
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
  if (!current) {
    return undefined;
  }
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
      (store as AuthProfileStore & { accounts: Record<string, StoredProviderAccount> }).accounts = nextAccounts;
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
  holdBillingUses?: boolean;
  holdEveryUse?: boolean;
  yes?: YesSource;
  clearOwnerBilling?: boolean;
  aroundWrite?: (store: AuthProfileStore) => () => void;
  preserveOperatorDisable?: boolean;
}): Promise<AuthProfileStore | null> {
  const runtimeCredential = params.runtimeCredential ?? resolveInlineOAuthCredential(params.credential);
  return await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    // Every upsert sets a credential, a rotation under the same Vault item included: the running gateway re-reads it.
    accountWrite: true,
    updater: (store) => {
      const afterWrite = params.aroundWrite?.(store);
      applyAuthProfileUpdate(store, params.profileId, params.credential, {
        holdBillingUses: params.holdBillingUses,
        ...(params.holdEveryUse ? { holdEveryUse: true } : {}),
        ...(params.yes ? { yes: params.yes } : {}),
        ...(params.clearOwnerBilling ? { clearOwnerBilling: true } : {}),
        ...(params.preserveOperatorDisable ? { preserveOperatorDisable: true } : {}),
      });
      afterWrite?.();
      return true;
    },
    onSavedSync: (savedStore) => {
      clearOAuthRefreshCredentialTerminal({
        scope: {
          storeIdentity: resolveAuthProfileStoreIdentity(params.agentDir),
          profileId: params.profileId,
        },
      });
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

// Canon fact (ruling 20): the operator-metadata carry rule and its rationale
// live with the data's other rules in canon/account-name.ts. An intentional
// clear is never resurrected: `providers.setAccountName` writes the profile
// directly rather than through this seam.

/**
 * Decide, once, where a newly added API key goes for each kind it serves
 * (canon/account-routability.ts, `placementsForNewAccount`): routable where no
 * plan covers the kind, not routable where one does. Stored as the account's
 * places and never evaluated again; only the operator moves them. With
 * `holdBillingUses`, a use that can bill is stored off and the account is
 * marked as awaiting the last step of adding, which confirms it
 * (`providers.confirmPlaces`). Every other kind of account has no stored place
 * and is routable.
 */
function placeNewApiKey(
  store: AuthProfileStore,
  profileId: string,
  options?: { holdBillingUses?: boolean; holdEveryUse?: boolean; yes?: YesSource },
): void {
  const credential = store.profiles[profileId]; // secret-scan-ok: credential shape only
  if (credential?.type !== "api_key") {
    return;
  }
  writeNewAccountPlacements({
    store,
    profileId,
    holdBillingUses: options?.holdBillingUses,
    ...(options?.holdEveryUse ? { holdEveryUse: true } : {}),
    ...(options?.yes ? { yes: options.yes } : {}),
  });
}

/**
 * Propagate an updated router connection's credential (`keyRef` or inline `key`) onto every derived
 * virtual account whose recorded `via.connectionProfileId` names this exact connection (T-1212).
 */
function syncDerivedVirtualAccountCredentials(
  store: AuthProfileStore,
  connectionProfileId: string,
  credential: AuthProfileCredential, // secret-scan-ok: credential shape only
): void {
  if (credential.type !== "api_key" || isVirtualAccountCredential(credential)) {
    return;
  }
  const hasKeyRef = credential.keyRef !== undefined;
  const hasKey = typeof credential.key === "string" && credential.key.trim().length > 0;
  if (!hasKeyRef && !hasKey) {
    return;
  }
  for (const derivedId of virtualAccountProfilesOf(store, connectionProfileId)) {
    const derived = store.profiles[derivedId];
    if (!isVirtualAccountCredential(derived)) {
      continue;
    }
    const nextDerived = { ...derived };
    if (hasKeyRef) {
      nextDerived.keyRef = { ...credential.keyRef! };
      delete nextDerived.key;
    } else if (hasKey) {
      nextDerived.key = credential.key;
      delete nextDerived.keyRef;
    }
    store.profiles[derivedId] = nextDerived;
  }
}

function applyAuthProfileUpdate(
  store: AuthProfileStore,
  profileId: string,
  credential: AuthProfileCredential, // secret-scan-ok: credential shape only
  options?: {
    holdBillingUses?: boolean;
    holdEveryUse?: boolean;
    yes?: YesSource;
    clearOwnerBilling?: boolean;
    preserveOperatorDisable?: boolean;
  },
): void {
  const isNew = !(profileId in store.profiles);
  store.profiles[profileId] = carryForwardOperatorMetadata(
    store.profiles[profileId], // secret-scan-ok: credential shape only
    credential,
  );
  syncDerivedVirtualAccountCredentials(store, profileId, store.profiles[profileId]);
  if (isNew) {
    appendNewProfileToExplicitOrder(store, profileId, credential.provider);
    placeNewApiKey(store, profileId, options);
  }
  if (options?.clearOwnerBilling && store.ownerBilling && profileId in store.ownerBilling) {
    const next = { ...store.ownerBilling };
    delete next[profileId];
    if (Object.keys(next).length > 0) {
      store.ownerBilling = next;
    } else {
      delete store.ownerBilling;
    }
  }
  // A deliberate reconnect lifts the operator's removal of this slot.
  delete store.externalCliRemoved?.[profileId];
  // An operator reconnect lifts a standing disable (ruling 21); when preserveOperatorDisable is set, it stays in place.
  if (!options?.preserveOperatorDisable) {
    delete store.operatorDisabled?.[profileId];
  }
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
  | { status: "terminal_suppressed"; attemptCount: number; failedAt: number }
  | { status: "retry_deferred"; attemptCount: number; retryAt: number }
  | {
      status: "profile_not_found" | "provider_mismatch" | "store_unavailable";
    };

/** Bound provider I/O while the authoritative refresh transaction remains owned. */
export const OAUTH_REFRESH_EXCHANGE_TIMEOUT_MS = 20_000;
export const OAUTH_REFRESH_ABORT_SETTLE_GRACE_MS = 5_000;

type OAuthRefreshBootstrapCredential = {
  profileId: string;
  credential: OAuthCredential; // secret-scan-ok: caller-provided in-memory credential
};

function resolveOAuthRefreshBootstrapCredential(params: {
  expectedProfileId: string;
  expectedProvider: string;
  bootstrap: OAuthRefreshBootstrapCredential | undefined;
}): OAuthCredential | undefined {
  const bootstrap = params.bootstrap;
  if (
    !bootstrap ||
    typeof bootstrap.profileId !== "string" ||
    !bootstrap.profileId.trim() ||
    bootstrap.profileId !== params.expectedProfileId
  ) {
    return undefined;
  }
  const credential = bootstrap.credential; // secret-scan-ok: runtime credential object
  if (
    !credential ||
    credential.type !== "oauth" ||
    typeof credential.provider !== "string" ||
    !credential.provider.trim() ||
    normalizeProviderIdForAuth(credential.provider) !== normalizeProviderIdForAuth(params.expectedProvider) ||
    typeof credential.expires !== "number" ||
    !Number.isFinite(credential.expires) ||
    credential.expires <= 0
  ) {
    return undefined;
  }
  const hasInlineCredential =
    typeof credential.access === "string" &&
    Boolean(credential.access.trim()) &&
    typeof credential.refresh === "string" &&
    Boolean(credential.refresh.trim());
  if (!hasInlineCredential && !isVaultBackedOAuthCredential(credential)) {
    return undefined;
  }
  return structuredClone(credential);
}

class AmbiguousOAuthRefreshTimeoutError extends Error {
  readonly oauthRefreshCredentialConsumed = true;

  constructor(timeoutMs: number) {
    super(`OAuth token exchange timed out after ${timeoutMs}ms`);
    this.name = "AmbiguousOAuthRefreshTimeoutError";
  }
}

class OAuthRefreshAlreadyInFlightError extends Error {
  readonly oauthRefreshCredentialConsumed = true;

  constructor() {
    super("OAuth token exchange is already in flight for this profile");
    this.name = "OAuthRefreshAlreadyInFlightError";
  }
}

class OAuthRefreshSupersededError extends Error {
  constructor(reason: string) {
    super(`OAuth token exchange was superseded by a newer auth-store state (${reason})`);
    this.name = "OAuthRefreshSupersededError";
  }
}

type OAuthExchangeDeadline = {
  callerDeadline: Promise<AmbiguousOAuthRefreshTimeoutError>;
  timeoutError: AmbiguousOAuthRefreshTimeoutError;
  start: () => AbortSignal;
  didAbort: () => boolean;
  settle: () => void;
};

/**
 * The exchange's two deadlines, armed when the exchange starts and shared with
 * every caller that joins this refresh: the exchange's signal aborts at the
 * exchange timeout, and callers stop waiting a grace later, so an exchange that
 * honors its signal reports its own failure first.
 */
function createOAuthExchangeDeadline(): OAuthExchangeDeadline {
  const timeoutError = new AmbiguousOAuthRefreshTimeoutError(OAUTH_REFRESH_EXCHANGE_TIMEOUT_MS);
  let exchange: Deadline | undefined;
  let caller: Deadline | undefined;
  let resolveCallerDeadline!: (error: AmbiguousOAuthRefreshTimeoutError) => void;
  const callerDeadline = new Promise<AmbiguousOAuthRefreshTimeoutError>((resolve) => {
    resolveCallerDeadline = resolve;
  });
  return {
    callerDeadline,
    timeoutError,
    start: () => {
      if (exchange) {
        throw new Error("OAuth token exchange deadline started more than once");
      }
      exchange = deadlineSignal({ timeoutMs: OAUTH_REFRESH_EXCHANGE_TIMEOUT_MS, label: "OAuth token exchange" });
      caller = deadlineSignal({ timeoutMs: OAUTH_REFRESH_EXCHANGE_TIMEOUT_MS + OAUTH_REFRESH_ABORT_SETTLE_GRACE_MS });
      caller.signal.addEventListener("abort", () => resolveCallerDeadline(timeoutError), { once: true });
      return exchange.signal;
    },
    // Neither deadline has a parent signal, so an abort is always the deadline's.
    didAbort: () => exchange?.signal.aborted === true,
    settle: () => {
      exchange?.clear();
      caller?.clear();
    },
  };
}

async function exchangeOAuthCredentialOwned(params: {
  credential: ResolvedOAuthCredential; // secret-scan-ok: type only
  exchange: (
    credential: Readonly<ResolvedOAuthCredential>, // secret-scan-ok: type only
    signal: AbortSignal,
  ) => Promise<OAuthRefreshUpdate>;
  deadline: OAuthExchangeDeadline;
}): Promise<OAuthRefreshUpdate> {
  const signal = params.deadline.start();
  try {
    return await params.exchange(structuredClone(params.credential), signal);
  } catch (error) {
    if (params.deadline.didAbort()) {
      throw params.deadline.timeoutError;
    }
    throw error;
  }
}

/** Refresh one OAuth credential through a durable two-phase exchange attempt. */
type RefreshOAuthProfileParams = {
  profileId: string;
  provider: string;
  exchange: (
    credential: Readonly<ResolvedOAuthCredential>, // secret-scan-ok: type only
    signal: AbortSignal,
  ) => Promise<OAuthRefreshUpdate>;
  agentDir?: string;
  /** Add-only seed for a credential discovered outside the persisted store. */
  bootstrapCredential?: OAuthRefreshBootstrapCredential;
  /** Operator-initiated retry; bypasses automatic suppression and backoff. */
  force?: boolean;
  /** Runs once after this attempt wins its final CAS and the store is durable. */
  onPersisted?: (result: {
    store: AuthProfileStore;
    credential: ResolvedOAuthCredential; // secret-scan-ok: post-persist runtime value
  }) => Promise<void>;
};

async function refreshOAuthProfileOwned(
  params: RefreshOAuthProfileParams,
  failureScope: OAuthRefreshFailureScope,
  deadline: OAuthExchangeDeadline,
): Promise<RefreshOAuthProfileResult> {
  const prepared: {
    status:
      | "store_unavailable"
      | "exchange_failed"
      | "terminal_suppressed"
      | "retry_deferred"
      | "profile_not_found"
      | "provider_mismatch"
      | "prepared";
    attempt?: OAuthRefreshAttempt;
    error?: unknown;
    attemptCount?: number;
    failedAt?: number;
    retryAt?: number;
  } = {
    status: "store_unavailable",
  };
  const preparedStore = await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    loadMode: "canonical-no-external-sync",
    updater: async (store) => {
      let current = store.profiles[params.profileId];
      let bootstrapped = false;
      // The canonical store is reloaded only after this lock is held. A
      // disconnect may therefore have landed after the caller observed an
      // external CLI credential; its tombstone is authoritative and must not
      // be cleared by an automatic health bootstrap.
      const externallyRemoved = Object.hasOwn(store.externalCliRemoved ?? {}, params.profileId);
      if (!current && !externallyRemoved) {
        const bootstrap = resolveOAuthRefreshBootstrapCredential({
          expectedProfileId: params.profileId,
          expectedProvider: params.provider,
          bootstrap: params.bootstrapCredential,
        });
        if (bootstrap) {
          current = bootstrap;
          store.profiles[params.profileId] = bootstrap;
          bootstrapped = true;
        }
      }
      if (!current || current.type !== "oauth") {
        prepared.status = "profile_not_found";
        return false;
      }
      if (normalizeProviderIdForAuth(current.provider) !== normalizeProviderIdForAuth(params.provider)) {
        prepared.status = "provider_mismatch";
        return false;
      }

      let resolvedCurrent: ResolvedOAuthCredential;
      try {
        resolvedCurrent = await resolveOAuthCredential({
          profileId: params.profileId,
          credential: current,
        });
      } catch (error) {
        prepared.status = "exchange_failed";
        prepared.error = error;
        return false;
      }

      const credentialHash = hashOAuthRefreshCredential(resolvedCurrent); // secret-scan-ok: one-way hash
      const refreshGate = resolveOAuthRefreshFailureGate({
        state: store.usageStats?.[params.profileId]?.oauthRefreshFailure,
        credentialHash,
        now: Date.now(),
        force: params.force,
        scope: failureScope,
      });
      if (refreshGate.status !== "allowed") {
        prepared.status = refreshGate.status;
        prepared.attemptCount = refreshGate.attemptCount;
        if (refreshGate.status === "terminal_suppressed") {
          prepared.failedAt = refreshGate.failedAt;
        } else {
          prepared.retryAt = refreshGate.retryAt;
        }
        // The caller supplied a valid external credential that was absent from
        // canonical storage. Persist that add-only seed even when an existing
        // failure gate correctly suppresses this exchange attempt.
        return bootstrapped;
      }
      // Operator ruling (#480): a forced (manual) attempt overrides cooldown
      // timers -- it becomes the new reference point, so transient history is
      // cleared and a failure after it restarts the ladder at rung one.
      // Terminal history stays: a forced attempt may bypass it for this
      // exchange, but never downgrades the decision.
      if (params.force) {
        const forcedStats = store.usageStats?.[params.profileId];
        if (forcedStats?.oauthRefreshFailure?.kind === "transient") {
          store.usageStats![params.profileId] = {
            ...forcedStats,
            oauthRefreshFailure: undefined,
          };
        }
      }
      prepared.attempt = beginOAuthRefreshAttempt({
        store,
        profileId: params.profileId,
        credential: resolvedCurrent, // secret-scan-ok: runtime provider input
        now: Date.now(),
      });
      prepared.status = "prepared";
      return true;
    },
  });

  if (prepared.status === "exchange_failed") {
    return { status: "exchange_failed", error: prepared.error };
  }
  if (prepared.status === "terminal_suppressed") {
    return {
      status: "terminal_suppressed",
      attemptCount: prepared.attemptCount!,
      failedAt: prepared.failedAt!,
    };
  }
  if (prepared.status === "retry_deferred") {
    return {
      status: "retry_deferred",
      attemptCount: prepared.attemptCount!,
      retryAt: prepared.retryAt!,
    };
  }
  if (!preparedStore || prepared.status !== "prepared" || !prepared.attempt) {
    if (prepared.status === "profile_not_found" || prepared.status === "provider_mismatch") {
      return { status: prepared.status };
    }
    return { status: "store_unavailable" };
  }
  const attempt = prepared.attempt;

  const commitFailure = async (error: unknown, forceTerminal = false): Promise<RefreshOAuthProfileResult> => {
    type CommitStatus = "pending" | "committed" | "superseded" | "credential_unavailable";
    let commitStatus: CommitStatus = "pending";
    const readCommitStatus = (): CommitStatus => commitStatus;
    let authorityError: unknown;
    let committedFailure: ReturnType<typeof computeOAuthRefreshFailureState> | undefined;
    const committedStore = await updateAuthProfileStoreWithLock({
      agentDir: params.agentDir,
      loadMode: "canonical-no-external-sync",
      updater: async (store) => {
        const authority = await resolveOAuthRefreshAttemptAuthority({
          store,
          profileId: params.profileId,
          provider: params.provider,
          attempt,
        });
        if (authority.status === "superseded") {
          commitStatus = "superseded";
          authorityError = new OAuthRefreshSupersededError(authority.reason);
          return false;
        }
        if (authority.status === "credential_unavailable") {
          commitStatus = "credential_unavailable";
          authorityError = authority.error;
          return false;
        }
        const existingStats = store.usageStats?.[params.profileId];
        committedFailure = computeOAuthRefreshFailureState({
          existing: existingStats?.oauthRefreshFailure,
          credentialHash: attempt.credentialHash,
          error,
          now: Date.now(),
          forceTerminal,
        });
        store.usageStats = store.usageStats ?? {};
        store.usageStats[params.profileId] = {
          ...existingStats,
          oauthRefreshFailure: committedFailure,
        };
        announceOAuthTerminalTransition({
          store,
          profileId: params.profileId,
          previous: existingStats?.oauthRefreshFailure,
          next: committedFailure,
        });
        announceOAuthTransientStreak({
          store,
          profileId: params.profileId,
          previous: existingStats?.oauthRefreshFailure,
          next: committedFailure,
        });
        commitStatus = "committed";
        return true;
      },
      onSavedSync: () => {
        if (committedFailure?.kind === "terminal") {
          markOAuthRefreshCredentialTerminal({
            scope: failureScope,
            credentialHash: attempt.credentialHash,
            failedAt: committedFailure.failedAt,
            attemptCount: committedFailure.attemptCount,
          });
        }
      },
    });
    const finalStatus = readCommitStatus();
    if (finalStatus === "superseded" || finalStatus === "credential_unavailable") {
      return { status: "exchange_failed", error: authorityError };
    }
    if (!committedStore || finalStatus !== "committed") {
      // The durable in-flight marker remains authoritative if the final write
      // cannot be completed, so the credential is still never replayed.
      return { status: "exchange_failed", error };
    }
    return { status: "exchange_failed", error };
  };

  let refreshed: OAuthRefreshUpdate;
  try {
    refreshed = await exchangeOAuthCredentialOwned({
      credential: attempt.credential, // secret-scan-ok: runtime provider input
      exchange: params.exchange,
      deadline,
    });
  } catch (error) {
    return await commitFailure(error);
  }
  if (
    typeof refreshed?.access !== "string" ||
    !refreshed.access.trim() ||
    typeof refreshed.refresh !== "string" ||
    !refreshed.refresh.trim() ||
    typeof refreshed.expires !== "number" ||
    !Number.isFinite(refreshed.expires) ||
    refreshed.expires <= Date.now()
  ) {
    return await commitFailure(new Error("OAuth exchange returned an invalid credential update"), true);
  }

  const committed: {
    status: "pending" | "updated" | "exchange_failed" | "superseded" | "credential_unavailable";
    credential?: ResolvedOAuthCredential;
    error?: unknown;
  } = { status: "pending" };
  const updatedStore = await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    loadMode: "canonical-no-external-sync",
    updater: async (store) => {
      const authority = await resolveOAuthRefreshAttemptAuthority({
        store,
        profileId: params.profileId,
        provider: params.provider,
        attempt,
      });
      if (authority.status === "superseded") {
        committed.status = "superseded";
        committed.error = new OAuthRefreshSupersededError(authority.reason);
        return false;
      }
      if (authority.status === "credential_unavailable") {
        committed.status = "credential_unavailable";
        committed.error = authority.error;
        return false;
      }
      const credential/* secret-scan-ok */ : ResolvedOAuthCredential = {
        ...authority.credential,
        ...refreshed,
        type: "oauth",
        provider: authority.storedCredential.provider,
      };
      try {
        store.profiles[params.profileId] = isVaultBackedOAuthCredential(authority.storedCredential)
          ? await rotateOAuthCredential({
              profileId: params.profileId,
              stored: authority.storedCredential,
              credential,
            })
          : credential;
      } catch (error) {
        const existingStats = store.usageStats?.[params.profileId];
        const failure = computeOAuthRefreshFailureState({
          existing: existingStats?.oauthRefreshFailure,
          credentialHash: attempt.credentialHash,
          error,
          now: Date.now(),
          forceTerminal: true,
        });
        store.usageStats = store.usageStats ?? {};
        store.usageStats[params.profileId] = {
          ...existingStats,
          oauthRefreshFailure: failure,
        };
        announceOAuthTerminalTransition({
          store,
          profileId: params.profileId,
          previous: existingStats?.oauthRefreshFailure,
          next: failure,
        });
        committed.status = "exchange_failed";
        committed.error = error;
        return true;
      }
      delete store.externalCliRemoved?.[params.profileId];
      clearTransientProfileFailureState(store, params.profileId);
      committed.status = "updated";
      committed.credential = credential;
      return true;
    },
    onSavedSync: (savedStore) => {
      if (committed.status === "exchange_failed") {
        const failure = savedStore.usageStats?.[params.profileId]?.oauthRefreshFailure;
        if (failure?.kind === "terminal") {
          markOAuthRefreshCredentialTerminal({
            scope: failureScope,
            credentialHash: attempt.credentialHash,
            failedAt: failure.failedAt,
            attemptCount: failure.attemptCount,
          });
        }
        return;
      }
      const credential = committed.credential; // secret-scan-ok: committed runtime value
      const storedCredential = savedStore.profiles[params.profileId]; // secret-scan-ok
      if (committed.status !== "updated" || !credential || !storedCredential) {
        return;
      }
      clearOAuthRefreshCredentialTerminal({
        scope: failureScope,
        credentialHash: attempt.credentialHash,
      });
      publishPersistedOAuthCredential({
        agentDir: params.agentDir,
        profileId: params.profileId,
        credential, // secret-scan-ok: in-process runtime event
        storedCredential,
      });
    },
  });

  if (committed.status === "exchange_failed") {
    return { status: "exchange_failed", error: committed.error };
  }
  if (committed.status === "superseded" || committed.status === "credential_unavailable") {
    return { status: "exchange_failed", error: committed.error };
  }
  if (!updatedStore || committed.status !== "updated" || !committed.credential) {
    if (committed.credential) {
      markOAuthRefreshCredentialTerminal({
        scope: failureScope,
        credentialHash: hashOAuthRefreshCredential(committed.credential),
        failedAt: Date.now(),
      });
    }
    return { status: "store_unavailable" };
  }
  const result = { store: updatedStore, credential: committed.credential }; // secret-scan-ok
  await params.onPersisted?.(result);
  return { status: "updated", ...result }; // secret-scan-ok
}

export async function refreshOAuthProfileWithLock(
  params: RefreshOAuthProfileParams,
): Promise<RefreshOAuthProfileResult> {
  const failureScope: OAuthRefreshFailureScope = {
    storeIdentity: resolveAuthProfileStoreIdentity(params.agentDir),
    profileId: params.profileId,
  };
  const deadline = createOAuthExchangeDeadline();
  const owner = startOAuthRefreshOwner({
    scope: failureScope,
    callerDeadline: deadline.callerDeadline,
    task: async () => await refreshOAuthProfileOwned(params, failureScope, deadline),
  });
  if (owner.status === "already_in_flight") {
    const first = await Promise.race([
      owner.operation.then(
        () => "settled" as const,
        () => "settled" as const,
      ),
      owner.callerDeadline.then(() => "deadline" as const),
    ]);
    if (first === "settled") {
      return await refreshOAuthProfileWithLock(params);
    }
    return { status: "exchange_failed", error: new OAuthRefreshAlreadyInFlightError() };
  }
  void owner.operation.then(deadline.settle, deadline.settle);
  const first = await Promise.race([
    owner.operation.then(
      (result) => ({ kind: "result" as const, result }),
      (error: unknown) => ({ kind: "error" as const, error }),
    ),
    deadline.callerDeadline.then((error) => ({ kind: "timeout" as const, error })),
  ]);
  if (first.kind === "result") {
    return first.result;
  }
  if (first.kind === "error") {
    throw first.error;
  }
  return { status: "exchange_failed", error: first.error };
}

export { dedupeProfileIds, listProfilesForProvider } from "./provider-profiles.js";

export type DeletedAuthProfile = {
  profileId: string;
  provider: string;
  type: AuthProfileCredential["type"];
};

export type DeleteAuthProfileResult =
  | { status: "deleted"; profile: DeletedAuthProfile }
  | { status: "not_found" }
  | { status: "store_unavailable" }
  /** A router connection's own account with derived accounts, and no confirm for that many (router S3). */
  | { status: "derived_unconfirmed"; derivedProfiles: string[] };

/** Delete one credential and every reference to it in one locked store update. */
export async function deleteAuthProfile(params: {
  profileId: string;
  agentDir?: string;
  /**
   * Also remove, in the same write, the router accounts derived from this one (router full integration, S3): the
   * caller has the operator's confirm for exactly this many. A different count removes nothing.
   */
  withDerivedCount?: number;
  /**
   * What happens after the delete to what still names the account. Either way routing rules, lists and the default
   * chain keep their entries: a route that starts with the account stops and says so, and a later entry is skipped.
   * `clean` (the default) takes the account out of the pools, the harnesses' own account lists and the migration
   * redirects, and out of a harness agent's allowed models while another entry stays; the agent's chosen model is
   * kept. `report` changes none of these and only logs a warning naming each place. It is for a caller that refused
   * while anything named the account (`forgetSignInHome`, D-1221: never move anything silently), so a reference that
   * appeared after its check stays visible.
   */
  afterwards?: "clean" | "report";
  /**
   * Why it goes, for the removal record the run-time reads (`routing/removed-accounts.ts`); default `operator`.
   * `false` records nothing: an account the same call has just created (a connect rolled back) has nothing that
   * depends on it.
   */
  removedBy?: RemovedAccountCause | false;
}): Promise<DeleteAuthProfileResult> {
  let deleted: DeletedAuthProfile | null = null;
  let unconfirmed: string[] | undefined;
  let derivedRemoved: string[] = [];
  const removedVirtualRefs: Record<string, { adapter: string; connectionProfileId: string; ref: string }> = {};
  const updated = await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      const credential = store.profiles[params.profileId];
      if (!credential) {
        return false;
      }
      const derived = virtualAccountProfilesOf(store, params.profileId);
      if (derived.length > 0 && params.withDerivedCount !== derived.length) {
        // The derived accounts would be left on a dead key: nothing is removed without the confirm for them.
        unconfirmed = derived;
        return false;
      }
      if (isVirtualAccountCredential(credential)) {
        removedVirtualRefs[params.profileId] = {
          adapter: credential.via.adapter,
          connectionProfileId: credential.via.connectionProfileId,
          ref: credential.via.ref,
        };
      }
      for (const profileId of derived) {
        const derivedCred = store.profiles[profileId];
        if (isVirtualAccountCredential(derivedCred)) {
          removedVirtualRefs[profileId] = {
            adapter: derivedCred.via.adapter,
            connectionProfileId: derivedCred.via.connectionProfileId,
            ref: derivedCred.via.ref,
          };
        }
        delete store.profiles[profileId];
      }
      derivedRemoved = derived;
      if (credential.type === "oauth") {
        const account = readStoredAccounts(store)[params.profileId];
        const rawAccountId = (credential as { accountId?: unknown }).accountId;
        const accountId = account?.accountId ?? (typeof rawAccountId === "string" ? rawAccountId : undefined);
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
      const storeWithAccounts = store as AuthProfileStore & { accounts?: Record<string, unknown> };
      if (storeWithAccounts.accounts) {
        delete storeWithAccounts.accounts[params.profileId];
        for (const profileId of derived) {
          delete storeWithAccounts.accounts[profileId];
        }
      }
      return true;
    },
  });
  if (!updated) {
    return { status: "store_unavailable" };
  }
  if (unconfirmed) {
    return { status: "derived_unconfirmed", derivedProfiles: unconfirmed };
  }
  if (!deleted) {
    return { status: "not_found" };
  }
  // Outside the store's lock: the record, then what names the removed accounts (`afterwards`). Never throws.
  await recordRemoval([params.profileId, ...derivedRemoved], params.removedBy ?? "operator", removedVirtualRefs);
  if (params.afterwards === "report") {
    await reportReferencesAfterRemoval([params.profileId, ...derivedRemoved]);
  } else {
    await cleanRoutingAfterRemoval([params.profileId, ...derivedRemoved]);
  }
  return { status: "deleted", profile: deleted };
}

type RemovedVirtualRefInfo = { adapter: string; connectionProfileId: string; ref: string };

/**
 * The `report` side of a removal: nothing is rewritten; a warning names each place that still names a removed account
 * (by list, rule, agent and pool id; never an address), for the operator to tidy by hand. Never throws.
 */
async function reportReferencesAfterRemoval(profileIds: readonly string[]): Promise<void> {
  try {
    const { findAccountReferences, hasNoAccountReferences } = await import("../routing/account-references.js");
    for (const profileId of profileIds) {
      const refs = findAccountReferences(profileId);
      if (hasNoAccountReferences(refs)) {
        continue;
      }
      log.warn(
        `evt=removed-account-references-left profile=${profileId} lists=${refs.routingLists.join(",")} rules=${refs.routingRules.join(",")} default=${refs.defaultChain} agents=${refs.harnessAgents.join(",")} pools=${[...refs.pools, ...refs.unreadablePools].join(",")} redirects=${refs.redirects}`,
      );
    }
  } catch (err) {
    log.warn(`evt=removed-account-references-unread error=${err instanceof Error ? err.name : "Error"}`);
  }
}

/**
 * Record that these accounts were really removed, before anything else runs after the delete (the routing clean-up, or
 * whatever a caller chooses instead), so every later step and every turn sees them as removed, not just missing. Never
 * throws: an unrecorded removal reads as "not known to be removed", today's behaviour.
 */
async function recordRemoval(
  profileIds: readonly string[],
  removedBy: RemovedAccountCause | false,
  removedVirtualRefs?: Readonly<Record<string, RemovedVirtualRefInfo>>,
): Promise<void> {
  if (!removedBy || profileIds.length === 0) {
    return;
  }
  try {
    const { promotePendingRouterDropsForConnection, recordRemovedAccounts, routerAccountIdentityHash } =
      await import("../routing/removed-accounts.js");
    let identities: Record<string, string> | undefined;
    if (removedVirtualRefs && Object.keys(removedVirtualRefs).length > 0) {
      try {
        const [{ getProvider }, { normalizeRouterUpstreamRootUrl }] = await Promise.all([
          import("../providers/store.js"),
          import("../../gateway/router-panel/config.js"),
        ]);
        const built: Record<string, string> = {};
        for (const [profileId, info] of Object.entries(removedVirtualRefs)) {
          const colon = info.connectionProfileId.indexOf(":");
          const connProviderId = colon > 0 ? info.connectionProfileId.slice(0, colon) : info.adapter;
          const providerRow = getProvider(connProviderId) ?? getProvider(info.adapter);
          const routerRoot = normalizeRouterUpstreamRootUrl(providerRow?.baseUrl);
          const hash = routerAccountIdentityHash(routerRoot, info.ref);
          if (hash) {
            built[profileId] = hash;
          }
        }
        if (Object.keys(built).length > 0) {
          identities = built;
        }
      } catch {
        // Without a readable provider root, the removal is recorded without an identity and fails closed on reconnect.
      }
    }
    recordRemovedAccounts(profileIds, removedBy, undefined, identities);
    // Whoever removed it, a router connection among these takes the accounts still waiting on it along. Removing one
    // account behind a router settles nothing: that router still answers.
    for (const profileId of profileIds) {
      promotePendingRouterDropsForConnection(profileId);
    }
  } catch {
    // See above.
  }
}

/** The `clean` side of a removal (`afterwards`): routing rules, lists and the default chain keep their entries. */
async function cleanRoutingAfterRemoval(profileIds: readonly string[]): Promise<void> {
  if (profileIds.length === 0) {
    return;
  }
  try {
    const { cleanRoutingAfterAccountsRemoved } = await import("../routing/removed-account-entries.js");
    await cleanRoutingAfterAccountsRemoved(profileIds);
  } catch {
    // The cleanup logs its own failures; compile already drops the dead entries as `account_removed`.
  }
  // Harness agents' allowed models lose their entries for the removed accounts while another entry stays.
  try {
    const { cleanHarnessModelsAfterAccountsRemoved } = await import("../routing/removed-account-harness-models.js");
    await cleanHarnessModelsAfterAccountsRemoved(profileIds);
  } catch {
    // The cleanup logs its own failures; the next boot cleans what is left.
  }
  // A removed account leaves every pool (D-1207 review P1-2): a stale id left in a list would be taken by the next
  // sign-in that lands on the same id, which would then skip the pool it was added from.
  try {
    const { removeProfilesFromAccountPools } = await import("../routing/pools-store.js");
    removeProfilesFromAccountPools(profileIds);
  } catch {
    // The reconcile never re-adds a removed id; a stale one is skipped by every read.
  }
  // And every harness's own list (`harnessPool:<name>`): a stale id would put an account signed in again under the same
  // id back into the lists that held it before.
  try {
    const { removeProfilesFromHarnessPoolValues } = await import("../routing/store.js");
    await removeProfilesFromHarnessPoolValues(profileIds);
  } catch {
    // Reads skip ids the auth store no longer holds, so a stale entry is inert until a sign-in reuses its id.
  }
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
}): Promise<
  { status: "updated"; removedProfiles: string[]; derivedProfiles: string[] } | { status: "store_unavailable" }
> {
  const providerKey = normalizeProviderIdForAuth(params.provider);
  const removed: string[] = [];
  // Router-derived accounts share the connection's key: no Vault item of their own (router full integration, S3).
  const derived: string[] = [];
  const removedVirtualRefs: Record<string, RemovedVirtualRefInfo> = {};
  const updated = await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      // Read before any removal: synced virtual/derived accounts share the parent connection's key and
      // must be removed together with their connection (never orphaned on a dead key, and never deleted
      // when disconnecting an unrelated direct upstream provider).
      const derivedBefore = new Set(
        Object.keys(store.profiles).filter((profileId) => isVirtualOrRouterDerivedProfile(store.profiles, profileId)),
      );
      const removedConnectionIds = new Set<string>();
      for (const [profileId, cred] of Object.entries(store.profiles)) {
        // Virtual accounts are never matched by `cred.provider` or `cred.via.adapter` (multiple
        // router provider IDs can share one adapter, and virtual accounts live under upstream
        // providers). They are removed in the second pass below strictly by removed parent ID.
        if (isVirtualAccountCredential(cred)) {
          continue;
        }
        if (normalizeProviderIdForAuth(cred.provider) === providerKey) {
          // Record the removal so the external CLI sync cannot resurrect the
          // same account from the host CLI's login (see externalCliRemoved).
          if (cred.type === "oauth") {
            const accounts = readStoredAccounts(store)[profileId];
            const credAccountId = (cred as { accountId?: unknown }).accountId;
            const accountId = accounts?.accountId ?? (typeof credAccountId === "string" ? credAccountId : undefined);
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
          if (derivedBefore.has(profileId)) {
            derived.push(profileId);
          } else {
            removedConnectionIds.add(profileId);
          }
          delete store.profiles[profileId];
          removed.push(profileId);
        }
      }
      // Also remove any synced virtual accounts whose `via.connectionProfileId` was just removed.
      if (removedConnectionIds.size > 0) {
        for (const [profileId, cred] of Object.entries(store.profiles)) {
          if (isVirtualAccountCredential(cred) && removedConnectionIds.has(cred.via.connectionProfileId)) {
            removedVirtualRefs[profileId] = {
              adapter: cred.via.adapter,
              connectionProfileId: cred.via.connectionProfileId,
              ref: cred.via.ref,
            };
            derived.push(profileId);
            delete store.profiles[profileId];
            removed.push(profileId);
          }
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
      // usageStats and cached accounts entries are keyed by profileId -- drop the accounts we just removed.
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
      const storeWithAccounts = store as AuthProfileStore & { accounts?: Record<string, unknown> };
      if (storeWithAccounts.accounts) {
        for (const profileId of removed) {
          if (profileId in storeWithAccounts.accounts) {
            delete storeWithAccounts.accounts[profileId];
            changed = true;
          }
        }
      }
      return changed;
    },
  });
  if (!updated) {
    return { status: "store_unavailable" };
  }
  await recordRemoval(removed, "provider-disconnect", removedVirtualRefs);
  await cleanRoutingAfterRemoval(removed);
  return { status: "updated", removedProfiles: removed, derivedProfiles: derived };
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
      if (freshStore.lastGood?.[provider] === profileId) {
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
  // Local bookkeeping may continue, but a failed lock must never turn this
  // stale whole-store snapshot into a disk write.
}
