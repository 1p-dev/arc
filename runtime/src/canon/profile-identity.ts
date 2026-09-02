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
 * auth-profiles/accounts.ts, store-coupled; the COMPARATORS and the slug
 * derivation live here as the fact's canonical rules, and the seam pins are
 * platform-tests/unit/onboard-second-account-connect.test.ts ("reconnect intent
 * (#485)").
 *
 * Three comparators, three deliberate postures:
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
