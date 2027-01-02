/**
 * Canon fact 4: profile-row identity — "which row does this credential
 * belong to", and how two account identities compare.
 *
 * The #485 design of record gives the fact exactly three inputs, in
 * precedence order: (1) a PROVEN identity match reuses an occupied row —
 * `sameOAuthAccount`, fail-closed, the sacred invariant (canon.md ruling 8a:
 * an unproven identity never overwrites a row); (2) threaded operator intent
 * (`preferredProfileId`) is honoured only when the row is FREE; (3) a
 * superseded terminal-dead origin is retired with its name carried (rulings
 * 8b/8c). The allocation mechanism (`chooseOAuthProfileId`) stays in
 * auth-profiles/accounts.ts, store-coupled; the COMPARATORS live here as the
 * fact's canonical rules, and the seam pins are
 * platform-tests/unit/onboard-second-account-connect.test.ts ("reconnect intent
 * (#485)").
 *
 * A profile id is a row handle, not an identity: a new row beyond a
 * provider's first gets an opaque `<provider>:acct-<8 hex>` id, and an
 * existing row keeps the id it has.
 * Allocation reads identity from the stored account fields, never from the id.
 *
 * Four comparators, four deliberate postures:
 * - `provenSameProviderAccount` — the strictest: only ids the provider itself
 *   issued count, so a browser or device-code sign-in gets a removed account's
 *   id only when it is that account.
 * - `sameOAuthAccount`   — fail-CLOSED: partial identity proves nothing.
 * - `provenDifferentAccount` — fail-OPEN: only a conflicting shared field
 *   proves difference; incomparable proves nothing.
 * - `sameKnownAccount`   — derived: some comparable field AND not provably
 *   different (the external-CLI sync's freshness rules key on it).
 */

import type { OAuthCredential } from "../agents/auth-profiles/types.js";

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

/** An identity with the organization the account pays through, where the provider names one. */
export type ProviderAccountIdentity = StoredAccountIdentity & { organizationId?: string };

type ProviderIssuedId = "accountId" | "userId" | "accountUserId" | "organizationId";

/**
 * The provider-issued ids that together name one account and its payer, by provider. One complete set is proof. A
 * ChatGPT workspace id is shared by its members, and one person can be in several Claude organizations, so neither
 * counts alone. A provider whose ids don't name the payer isn't listed, and gives no such proof.
 */
const PROVIDER_ACCOUNT_PROOF: Readonly<Record<string, readonly (readonly ProviderIssuedId[])[]>> = {
  anthropic: [["accountId", "organizationId"]],
  "openai-codex": [["accountUserId"], ["userId", "accountId"]],
};

const PROVIDER_ISSUED_IDS: readonly ProviderIssuedId[] = ["accountId", "userId", "accountUserId", "organizationId"];

/**
 * Whether the provider's own ids prove that two identities are the very same account of `provider`. An email or a name
 * never counts, and any id both sides know must agree.
 */
export function provenSameProviderAccount(
  provider: string,
  a: ProviderAccountIdentity,
  b: ProviderAccountIdentity,
): boolean {
  const known = (id: ProviderIssuedId): boolean =>
    Boolean(normalizedIdentityValue(a[id]) && normalizedIdentityValue(b[id]));
  const equal = (id: ProviderIssuedId): boolean => normalizedIdentityValue(a[id]) === normalizedIdentityValue(b[id]);
  if (PROVIDER_ISSUED_IDS.some((id) => known(id) && !equal(id))) {
    return false;
  }
  const key = provider.trim().toLowerCase();
  const proofs = Object.hasOwn(PROVIDER_ACCOUNT_PROOF, key) ? PROVIDER_ACCOUNT_PROOF[key] : [];
  return proofs.some((ids) => ids.every(known));
}

/**
 * Whether two profile identities PROVABLY belong to different accounts:
 * compare every shared identity field and treat any conflict as proof of a
 * different account. An equal workspace accountId must not hide different
 * memberships or users. Incomparable identities prove nothing and do not count
 * as different -- callers that must not lose data on partial capture rely on
 * this fail-open shape.
 */
export function provenDifferentAccount(a: StoredAccountIdentity, b: StoredAccountIdentity): boolean {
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

/**
 * The KNOWN-account posture: some comparable field exists AND nothing proves
 * difference. Weaker than `sameOAuthAccount` on purpose — it accepts pairs
 * the fail-closed comparator rejects (e.g. a one-sided userId with matching
 * emails) — and the external-CLI sync's monotonic-freshness rule keys on it.
 */
export function sameKnownAccount(a: StoredAccountIdentity, b: StoredAccountIdentity): boolean {
  const hasComparableIdentity = Boolean(
    (a.accountId && b.accountId) ||
    (a.accountUserId && b.accountUserId) ||
    (a.userId && b.userId) ||
    (a.email && b.email),
  );
  return hasComparableIdentity && !provenDifferentAccount(a, b);
}

/** Identity carried BY a credential itself (some OAuth credentials embed
 * account fields; all may carry an email). The store-merged view — plugin
 * accounts entry over credential fields — stays in accounts.ts, store-coupled. */
export function credentialAccountIdentity(cred: OAuthCredential): StoredAccountIdentity {
  const rawAccountId = (cred as { accountId?: unknown }).accountId;
  const accountId = typeof rawAccountId === "string" ? rawAccountId : undefined;
  const rawUserId = (cred as { userId?: unknown }).userId;
  const userId = typeof rawUserId === "string" ? rawUserId : undefined;
  const rawAccountUserId = (cred as { accountUserId?: unknown }).accountUserId;
  const accountUserId = typeof rawAccountUserId === "string" ? rawAccountUserId : undefined;
  return {
    ...(cred.email ? { email: cred.email } : {}),
    ...(accountId ? { accountId } : {}),
    ...(userId ? { userId } : {}),
    ...(accountUserId ? { accountUserId } : {}),
  };
}
