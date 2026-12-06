// Canon facts: the account-name rules (ruling 20) and the profile-identity
// comparators (fact 4) are owned by canon/account-name.ts and
// canon/profile-identity.ts; this module re-exports them for its existing
// consumers and keeps only the store-coupled pieces.
import {
  profileSlugFromOAuthAccount,
  sameOAuthAccount,
  type OAuthAccountIdentity,
  type StoredAccountIdentity,
} from "../../canon/profile-identity.js";
import { isVirtualAccountProfileId } from "../providers/virtual-account-adapter.js";
import type { AuthProfileStore } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

export {
  authProfileDisplayName,
  PROVIDER_ACCOUNT_NAME_MAX_LENGTH,
  withAuthProfileDisplayName,
} from "../../canon/account-name.js";
export {
  credentialAccountIdentity,
  profileSlugFromOAuthAccount,
  provenDifferentAccount,
  sameKnownAccount,
  sameOAuthAccount,
  type OAuthAccountIdentity,
  type StoredAccountIdentity,
} from "../../canon/profile-identity.js";

/**
 * Parsed sign-in identity for a connected account. It lives in the foreign
 * `accounts` map (profileId -> identity) because the core store schema predates
 * it. Runtime mutation helpers keep the map synchronized with credentials while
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
    cred && "accountId" in cred ? asIdentityString((cred as { accountId?: unknown }).accountId) : undefined;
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

function normalizedIdentityValue(value?: string): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

function providerForProfile(store: AuthProfileStore, profileId: string): string {
  return store.profiles[profileId]?.provider ?? profileId.split(":")[0] ?? "";
}

function normalizedProvider(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * True when the credential stored at `profileId` is a router's virtual account (it carries
 * `via`). Its id belongs to the router sync: a direct sign-in never lands on it, even for the
 * same upstream account (T-1206: a direct D3 sign-in took over `anthropic:via:cliproxy:a5`).
 * Decided by the credential, never by the id's shape: a direct sign-in already stored under a
 * `:via:` id (an earlier takeover) is a direct account and stays one.
 */
export function isRouterOwnedProfile(store: AuthProfileStore, profileId: string): boolean {
  return isVirtualAccountCredential(store.profiles[profileId]);
}

/**
 * Choose a collision-safe OAuth profile id from the live locked store.
 * Existing ids are never renamed. An occupied id is reused only when its
 * recorded identity provably matches the incoming account. A router's virtual
 * account is never reused or counted: a direct sign-in of the same account
 * gets an id of its own beside it.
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
  // A new row is never made under a free `:via:` id: the router sync may claim that id later.
  const preferredDirectId =
    preferredProfileId && !isVirtualAccountProfileId(preferredProfileId) ? preferredProfileId : undefined;
  const existing = Object.keys(params.store.profiles).filter(
    (profileId) =>
      normalizedProvider(providerForProfile(params.store, profileId)) === providerKey &&
      !isRouterOwnedProfile(params.store, profileId),
  );

  if (params.account) {
    for (const profileId of existing) {
      if (sameOAuthAccount(storedAccountIdentityForProfile(params.store, profileId), params.account)) {
        return profileId;
      }
    }
  }

  const isFree = (profileId: string): boolean => !params.store.profiles[profileId];
  if (existing.length === 0) {
    if (preferredDirectId && isFree(preferredDirectId)) {
      return preferredDirectId;
    }
    if (isFree(defaultId)) {
      return defaultId;
    }
  } else if (preferredDirectId && isFree(preferredDirectId)) {
    return preferredDirectId;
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
