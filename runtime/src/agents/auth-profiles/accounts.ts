// Canon facts: the account-name rules (ruling 20) and the profile-identity
// comparators (fact 4) are owned by canon/account-name.ts and
// canon/profile-identity.ts; this module re-exports them for its existing
// consumers and keeps only the store-coupled pieces.
import { randomBytes } from "node:crypto";
import {
  provenSameProviderAccount,
  type ProviderAccountIdentity,
  sameOAuthAccount,
  type OAuthAccountIdentity,
  type StoredAccountIdentity,
} from "../../canon/profile-identity.js";
import { isVirtualAccountProfileId } from "../providers/virtual-account-adapter.js";
import type { AuthProfileStore, RemovedProfileTombstone } from "./types.js";
import { formatVirtualAccountPlanLabel, isVirtualAccountCredential } from "./virtual-account-fields.js";

export {
  authProfileDisplayName,
  PROVIDER_ACCOUNT_NAME_MAX_LENGTH,
  withAuthProfileDisplayName,
} from "../../canon/account-name.js";
export {
  credentialAccountIdentity,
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

/**
 * What is stored about a profile's account. A router's account keeps its record under the router's own reference
 * (`details.viaRef`): one stored for another reference is some other account's, so it is no record of this one.
 */
export function storedAccountOfProfile(store: AuthProfileStore, profileId: string): StoredProviderAccount | undefined {
  const account = readStoredAccounts(store)[profileId];
  const credential = store.profiles?.[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  if (!isVirtualAccountCredential(credential)) {
    return account;
  }
  const viaRef = account?.details?.viaRef;
  return typeof viaRef === "string" && viaRef.trim() === credential.via.ref ? account : undefined;
}

/**
 * The account's plan by name ("Claude Max 20x"). A router's account: what the router itself says, else what the last
 * usage read stored, else `observed`; an API key behind a router has none. A direct account: what was stored.
 */
export function accountPlanLabel(store: AuthProfileStore, profileId: string, observed?: string): string | undefined {
  const account = storedAccountOfProfile(store, profileId);
  const credential = store.profiles?.[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  if (!isVirtualAccountCredential(credential)) {
    return account?.planLabel;
  }
  return credential.accountKind === "api"
    ? undefined
    : formatVirtualAccountPlanLabel(
        credential.provider,
        credential.display?.plan ?? account?.planLabel ?? account?.plan ?? observed,
      );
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

/** The organization an account pays through, where its provider names one. */
export function accountOrganizationId(account: StoredProviderAccount | undefined): string | undefined {
  return asIdentityString(account?.details?.organizationUuid);
}

/** The identity kept of a sign-in that is being removed; read before its row goes. */
export function removedProfileTombstone(store: AuthProfileStore, profileId: string): RemovedProfileTombstone {
  const organizationId = accountOrganizationId(readStoredAccounts(store)[profileId]);
  return {
    ...storedAccountIdentityForProfile(store, profileId),
    ...(organizationId ? { organizationId } : {}),
    removedAt: Date.now(),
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

const MAX_PROFILE_ID_MINT_ATTEMPTS = 64;

/** Identity values shorter than this are too common to treat as naming the account inside an id. */
const MIN_IDENTITY_MATCH_LENGTH = 3;

function slugForIdMatch(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "");
}

/**
 * Whether a proposed profile id's suffix carries the account's identity: any "@", or the incoming
 * email, accountId, userId or accountUserId, raw or in the old slug form (`alex-example.com`).
 * Such an id is never used for a new row; an existing row under one still reconnects by identity.
 */
function profileIdNamesAccount(profileId: string, account?: OAuthAccountIdentity): boolean {
  const colon = profileId.indexOf(":");
  const suffix = (colon < 0 ? "" : profileId.slice(colon + 1)).toLowerCase();
  if (suffix.includes("@")) {
    return true;
  }
  for (const raw of [account?.email, account?.accountId, account?.userId, account?.accountUserId]) {
    const value = normalizedIdentityValue(raw)?.toLowerCase();
    if (!value || value.length < MIN_IDENTITY_MATCH_LENGTH) {
      continue;
    }
    const slug = slugForIdMatch(value);
    if (suffix.includes(value) || (slug.length >= MIN_IDENTITY_MATCH_LENGTH && suffix.includes(slug))) {
      return true;
    }
  }
  return false;
}

/** Eight lowercase hex characters: the opaque part of a newly minted profile id. */
function randomProfileIdSuffix(): string {
  return randomBytes(4).toString("hex");
}

/**
 * The id a removed account had, when the provider's own ids prove this sign-in is that account: the latest removal
 * first. What still names the id then finds its account again. A router's account is the router sync's to bring back.
 */
function removedIdOfAccount(params: {
  store: AuthProfileStore;
  providerKey: string;
  account: ProviderAccountIdentity;
}): string | undefined {
  const { store, providerKey, account } = params;
  return Object.entries(store.externalCliRemoved ?? {})
    .filter(
      ([profileId, removed]) =>
        !store.profiles[profileId] &&
        !isVirtualAccountProfileId(profileId) &&
        normalizedProvider(profileId.split(":")[0] ?? "") === providerKey &&
        provenSameProviderAccount(providerKey, removed, account),
    )
    .toSorted(([, a], [, b]) => b.removedAt - a.removedAt)[0]?.[0];
}

/**
 * Choose a collision-safe OAuth profile id from the live locked store.
 * Existing ids are never renamed. An occupied id is reused only when its
 * recorded identity provably matches the incoming account. A router's virtual
 * account is never reused or counted: a direct sign-in of the same account
 * gets an id of its own beside it.
 *
 * A sign-in that comes through here gets a removed account's id only when its
 * provider's own ids prove it is the same account. Any other gets a new id.
 *
 * A new row beyond the provider's first gets an opaque id
 * (`<provider>:acct-<8 hex>`). A profile id is a handle, never parsed for
 * identity, and an existing row keeps the id it has.
 */
export function chooseOAuthProfileId(params: {
  provider: string;
  account?: ProviderAccountIdentity;
  preferredProfileId?: string;
  store: AuthProfileStore;
  /** Ids with a removal record, for accounts that were no sign-in (`routing/removed-accounts.ts`). */
  removedProfileIds?: ReadonlySet<string>;
  /** Source of the opaque suffix; tests inject one. Defaults to 4 random bytes as hex. */
  mintSuffix?: () => string;
}): string {
  const provider = params.provider.trim();
  const providerKey = normalizedProvider(provider);
  const preferredProfileId = normalizedIdentityValue(params.preferredProfileId);
  const profilePrefix = preferredProfileId?.split(":")[0]?.trim() || provider;
  const defaultId = `${profilePrefix}:default`;
  // A new row is never made under a free `:via:` id: the router sync may claim that id later. Nor under one
  // that names the account: provider builders still propose `<provider>:<email>`.
  const preferredDirectId =
    preferredProfileId &&
    !isVirtualAccountProfileId(preferredProfileId) &&
    !profileIdNamesAccount(preferredProfileId, params.account)
      ? preferredProfileId
      : undefined;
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
    const removedId = removedIdOfAccount({ store: params.store, providerKey, account: params.account });
    if (removedId) {
      return removedId;
    }
  }

  const isFree = (profileId: string): boolean =>
    !params.store.profiles[profileId] &&
    !Object.hasOwn(params.store.externalCliRemoved ?? {}, profileId) &&
    !params.removedProfileIds?.has(profileId);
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

  // 32 bits per draw: a taken id is rare, so a long run of them means a broken suffix source.
  const mintSuffix = params.mintSuffix ?? randomProfileIdSuffix;
  for (let attempt = 0; attempt < MAX_PROFILE_ID_MINT_ATTEMPTS; attempt++) {
    const candidate = `${profilePrefix}:acct-${mintSuffix()}`;
    if (isFree(candidate)) {
      return candidate;
    }
  }
  throw new Error(`could not mint a free ${profilePrefix} profile id`);
}
