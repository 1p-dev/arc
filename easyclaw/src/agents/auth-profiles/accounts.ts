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
 * Parsed sign-in identity for a connected account. The plugin writes an
 * `accounts` map (profileId -> identity) as a foreign top-level key on the
 * auth-profile store. The gateway does not own the key (it is absent from
 * {@link AuthProfileStore}) but `collectForeignStoreKeys` preserves it through
 * every load/save, so it is read with a narrow cast. Never carries a token.
 */
export type StoredProviderAccount = {
  email?: string;
  name?: string;
  plan?: string;
  planLabel?: string;
  rateTier?: string;
  orgName?: string;
  accountId?: string;
};

export function readStoredAccounts(store: AuthProfileStore): Record<string, StoredProviderAccount> {
  const accounts = (store as { accounts?: unknown }).accounts;
  if (!accounts || typeof accounts !== "object") {
    return {};
  }
  return accounts as Record<string, StoredProviderAccount>;
}

/** The fields that distinguish two accounts of one provider. */
export type StoredAccountIdentity = {
  email?: string;
  accountId?: string;
};

/**
 * Whether two profile identities PROVABLY belong to different accounts:
 * stable account id first, then email (case-insensitive). Incomparable
 * identities (one side has only an id, the other only an email) prove
 * nothing and do not count as different -- callers that must not lose
 * data on partial identity capture rely on this fail-open shape.
 */
export function provenDifferentAccount(
  a: StoredAccountIdentity,
  b: StoredAccountIdentity,
): boolean {
  if (a.accountId && b.accountId) {
    return a.accountId !== b.accountId;
  }
  if (a.email && b.email) {
    return a.email.toLowerCase() !== b.email.toLowerCase();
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
  const email = asIdentityString(account?.email) ?? asIdentityString(cred?.email);
  if (!accountId && !email) {
    return undefined;
  }
  return {
    ...(email ? { email } : {}),
    ...(accountId ? { accountId } : {}),
  };
}
