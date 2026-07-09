import type { AuthProfileStore } from "./types.js";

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

/** The accounts map is foreign-written JSON; tolerate non-string junk. */
function asIdentityString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

/**
 * Best-known identity for a profile, merged PER FIELD: accountId from the
 * plugin-captured account, email from the account entry or else the email
 * recorded on the credential itself. A partial accounts entry must not hide a
 * known credential email -- identity comparisons rely on every known field.
 * Undefined when nothing identifies the account.
 */
export function storedAccountIdentityForProfile(
  store: AuthProfileStore,
  profileId: string,
): StoredAccountIdentity | undefined {
  const account = readStoredAccounts(store)[profileId];
  const accountId = asIdentityString(account?.accountId);
  const email =
    asIdentityString(account?.email) ?? asIdentityString(store.profiles[profileId]?.email);
  if (!accountId && !email) {
    return undefined;
  }
  return {
    ...(email ? { email } : {}),
    ...(accountId ? { accountId } : {}),
  };
}
