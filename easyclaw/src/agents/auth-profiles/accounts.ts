import type { AuthProfileCredential, AuthProfileStore } from "./types.js";

export const PROVIDER_ACCOUNT_NAME_MAX_LENGTH = 64;
const PROVIDER_ACCOUNT_NAME_METADATA_KEY = "displayName";

/** Operator-defined name for one provider account, stored as non-secret auth
 * profile metadata so it follows the exact credential across every surface. */
export function authProfileDisplayName(
  credential: AuthProfileCredential | undefined, // secret-scan-ok -- typed runtime value, not a literal secret
): string | undefined {
  const value = credential?.metadata?.[PROVIDER_ACCOUNT_NAME_METADATA_KEY];
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** Return a credential copy with its operator-defined display name set or
 * cleared, preserving every provider-specific metadata field. */
export function withAuthProfileDisplayName(
  credential: AuthProfileCredential, // secret-scan-ok -- typed runtime value, not a literal secret
  displayName: string | undefined,
): AuthProfileCredential {
  const metadata = { ...(credential.metadata ?? {}) };
  if (displayName) {
    metadata[PROVIDER_ACCOUNT_NAME_METADATA_KEY] = displayName;
  } else {
    delete metadata[PROVIDER_ACCOUNT_NAME_METADATA_KEY];
  }
  if (Object.keys(metadata).length > 0) {
    return { ...credential, metadata };
  }
  const { metadata: _metadata, ...credentialWithoutMetadata } = credential;
  return credentialWithoutMetadata as AuthProfileCredential;
}

/**
 * Parsed sign-in identity for a connected account. It lives in the foreign
 * `accounts` map (profileId -> identity) because the core store schema predates
 * it. Gateway mutation helpers keep the map synchronized with credentials while
 * `collectForeignStoreKeys` preserves it through every load/save. Never carries
 * a token.
 */
export type StoredProviderAccount = {
  provider?: string;
  profileSource?: "oauth" | "api_key";
  email?: string;
  name?: string;
  plan?: string;
  planLabel?: string;
  rateTier?: string;
  orgName?: string;
  accountId?: string;
  userId?: string;
  accountUserId?: string;
  fetchedAt?: number;
  /**
   * Public expiry of the OAuth credential used to collect this account record.
   * Vault-backed profiles expose expiry but not token material, so this marker
   * lets status detect rotations without resolving the secret on every poll.
   */
  credentialExpiresAt?: number;
  tokenFingerprint?: string;
  details?: Record<string, unknown>;
};

export function readStoredAccounts(store: AuthProfileStore): Record<string, StoredProviderAccount> {
  const accounts = (store as { accounts?: unknown }).accounts;
  if (!accounts || typeof accounts !== "object" || Array.isArray(accounts)) {
    return {};
  }
  return accounts as Record<string, StoredProviderAccount>;
}

/** The fields that distinguish two accounts of one provider. */
export type StoredAccountIdentity = {
  email?: string;
  accountId?: string;
  userId?: string;
  accountUserId?: string;
};

export type OAuthAccountIdentity = StoredAccountIdentity;

function normalizedIdentityValue(value?: string): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

function normalizedEmail(value?: string): string | undefined {
  return normalizedIdentityValue(value)?.toLowerCase();
}

/** A profile-name-safe slug from the strongest available OAuth identity. */
export function profileSlugFromOAuthAccount(account?: OAuthAccountIdentity): string | undefined {
  const accountUserId = normalizedIdentityValue(account?.accountUserId);
  const userId = normalizedIdentityValue(account?.userId);
  const accountId = normalizedIdentityValue(account?.accountId);
  const raw =
    accountUserId ||
    (userId && accountId ? `${userId}-${accountId}` : undefined) ||
    userId ||
    accountId ||
    normalizedIdentityValue(account?.email);
  if (!raw) {
    return undefined;
  }
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "");
  return slug || undefined;
}

/**
 * Whether two OAuth identities provably denote the same account. Rich user and
 * workspace identities must be complete on both sides; partial identities fail
 * closed so a reconnect can never replace an unproven credential.
 */
export function sameOAuthAccount(a?: OAuthAccountIdentity, b?: OAuthAccountIdentity): boolean {
  if (!a || !b) {
    return false;
  }

  const aAccountUserId = normalizedIdentityValue(a.accountUserId);
  const bAccountUserId = normalizedIdentityValue(b.accountUserId);
  if (aAccountUserId || bAccountUserId) {
    return Boolean(aAccountUserId && bAccountUserId && aAccountUserId === bAccountUserId);
  }

  const aUserId = normalizedIdentityValue(a.userId);
  const bUserId = normalizedIdentityValue(b.userId);
  const aAccountId = normalizedIdentityValue(a.accountId);
  const bAccountId = normalizedIdentityValue(b.accountId);
  if (aUserId || bUserId) {
    if (!aUserId || !bUserId) {
      return false;
    }
    if (aAccountId || bAccountId) {
      return Boolean(aAccountId && bAccountId && aUserId === bUserId && aAccountId === bAccountId);
    }
    return aUserId === bUserId;
  }

  let compared = false;
  if (aAccountId && bAccountId) {
    compared = true;
    if (aAccountId !== bAccountId) {
      return false;
    }
  }

  const aEmail = normalizedEmail(a.email);
  const bEmail = normalizedEmail(b.email);
  if (aEmail && bEmail) {
    compared = true;
    if (aEmail !== bEmail) {
      return false;
    }
  }

  return compared;
}

/**
 * Whether two profile identities PROVABLY belong to different accounts:
 * compare every shared identity field and treat any conflict as proof of a
 * different account. An equal workspace accountId must not hide different
 * memberships or users. Incomparable identities prove nothing and do not count
 * as different -- callers that must not lose data on partial capture rely on
 * this fail-open shape.
 */
export function provenDifferentAccount(
  a: StoredAccountIdentity,
  b: StoredAccountIdentity,
): boolean {
  if (a.accountId && b.accountId && a.accountId !== b.accountId) {
    return true;
  }
  if (a.accountUserId && b.accountUserId && a.accountUserId !== b.accountUserId) {
    return true;
  }
  if (a.userId && b.userId && a.userId !== b.userId) {
    return true;
  }
  if (a.email && b.email && a.email.toLowerCase() !== b.email.toLowerCase()) {
    return true;
  }
  return false;
}

/** The accounts map is foreign-written JSON; tolerate non-string junk. */
function asIdentityString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

/**
 * Best-known identity for a profile, merged PER FIELD: from the
 * plugin-captured account first, then from the credential itself (some OAuth
 * credentials carry an accountId, all may carry an email). A partial accounts
 * entry must not hide a known credential field -- identity comparisons rely
 * on every known field. Undefined when nothing identifies the account.
 */
export function storedAccountIdentityForProfile(
  store: AuthProfileStore,
  profileId: string,
): StoredAccountIdentity | undefined {
  const account = readStoredAccounts(store)[profileId];
  const cred = store.profiles[profileId];
  const credAccountId =
    cred && "accountId" in cred
      ? asIdentityString((cred as { accountId?: unknown }).accountId)
      : undefined;
  const accountId = asIdentityString(account?.accountId) ?? credAccountId;
  const userId = asIdentityString(account?.userId);
  const accountUserId = asIdentityString(account?.accountUserId);
  const email = asIdentityString(account?.email) ?? asIdentityString(cred?.email);
  if (!accountId && !accountUserId && !userId && !email) {
    return undefined;
  }
  return {
    ...(email ? { email } : {}),
    ...(accountId ? { accountId } : {}),
    ...(userId ? { userId } : {}),
    ...(accountUserId ? { accountUserId } : {}),
  };
}

function providerForProfile(store: AuthProfileStore, profileId: string): string {
  return store.profiles[profileId]?.provider ?? profileId.split(":")[0] ?? "";
}

function normalizedProvider(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Choose a collision-safe OAuth profile id from the live locked store.
 * Existing ids are never renamed. An occupied id is reused only when its
 * recorded identity provably matches the incoming account.
 */
export function chooseOAuthProfileId(params: {
  provider: string;
  account?: OAuthAccountIdentity;
  preferredProfileId?: string;
  store: AuthProfileStore;
}): string {
  const provider = params.provider.trim();
  const providerKey = normalizedProvider(provider);
  const preferredProfileId = normalizedIdentityValue(params.preferredProfileId);
  const profilePrefix = preferredProfileId?.split(":")[0]?.trim() || provider;
  const defaultId = `${profilePrefix}:default`;
  const existing = Object.keys(params.store.profiles).filter(
    (profileId) => normalizedProvider(providerForProfile(params.store, profileId)) === providerKey,
  );

  if (params.account) {
    for (const profileId of existing) {
      if (
        sameOAuthAccount(storedAccountIdentityForProfile(params.store, profileId), params.account)
      ) {
        return profileId;
      }
    }
  }

  const isFree = (profileId: string): boolean => !params.store.profiles[profileId];
  if (existing.length === 0) {
    if (preferredProfileId && isFree(preferredProfileId)) {
      return preferredProfileId;
    }
    if (isFree(defaultId)) {
      return defaultId;
    }
  } else if (preferredProfileId && isFree(preferredProfileId)) {
    return preferredProfileId;
  }

  const slug = profileSlugFromOAuthAccount(params.account);
  if (slug) {
    let candidate = `${profilePrefix}:${slug}`;
    let suffix = 2;
    while (!isFree(candidate)) {
      candidate = `${profilePrefix}:${slug}-${suffix++}`;
    }
    return candidate;
  }

  let suffix = 2;
  while (!isFree(`${profilePrefix}:account-${suffix}`)) {
    suffix += 1;
  }
  return `${profilePrefix}:account-${suffix}`;
}
