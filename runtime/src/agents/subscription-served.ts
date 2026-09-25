// Whether a provider's models are plan-billed here, answered from an auth
// profile store already in hand.
//
// `isSubscriptionServed` in tools/model-billing.ts asks the same question by
// reading the auth store file, which a tool body may do. A caller on the turn
// path may not (scripts/check-turn-path-whole-reads.mjs): the Model Router's
// need tier (agents/model-picks.ts) resolves a model for every Fold summary.
// So this module answers from the store the runtime already holds in memory
// (`ensureAuthProfileStore`), by the same rules, and reads no file.
// `tools/model-billing.test.ts` holds the two to the same answer.

import { authProfileDeclinedPlan, authProfileOnPlan, isSignInCredentialType } from "../canon/account-plan.js";
import { curatedProviderAccount } from "../catalog/curated-models.js";

type StoredCredential = { type?: unknown; provider?: unknown; metadata?: Readonly<Record<string, unknown>> };

function normalizeProviderKey(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * True when any credential in `profiles` belongs to `target` and answers
 * `proves`. A credential belongs to the provider its own `provider` field
 * names; the profile id's prefix counts only for a legacy row that carries
 * none, because ids are operator-nameable.
 */
function hasCredential(
  target: string,
  profiles: Readonly<Record<string, unknown>> | undefined,
  proves: (credential: StoredCredential) => boolean,
): boolean {
  if (!target || !profiles || typeof profiles !== "object") {
    return false;
  }
  for (const [profileId, value] of Object.entries(profiles)) {
    if (!value || typeof value !== "object") {
      continue;
    }
    const credential = value as StoredCredential;
    if (!proves(credential)) {
      continue;
    }
    const owner = normalizeProviderKey(credential.provider);
    if (owner ? owner === target : normalizeProviderKey(profileId.split(":")[0]) === target) {
      return true;
    }
  }
  return false;
}

/**
 * `isSubscriptionServed`, from an auth profile store already in hand: the
 * catalogue's `account.plan` "always" (with `planUnlessDeclined`, unless every
 * stored profile of the provider declined it); "oauth" with any stored sign-in
 * of the provider; or `account.accountPlan` with any stored profile of the
 * provider marked on. Availability does not enter: a disabled or cooled
 * account still proves the plan (#524).
 */
export function isSubscriptionServedByStore(
  provider: string,
  store: { profiles?: Readonly<Record<string, unknown>> } | undefined,
): boolean {
  const target = normalizeProviderKey(provider);
  const account = curatedProviderAccount(target);
  const profiles = store?.profiles;
  if (account?.plan === "always") {
    return (
      account.planUnlessDeclined !== true ||
      !hasCredential(target, profiles, () => true) ||
      hasCredential(target, profiles, (c) => !authProfileDeclinedPlan(c))
    );
  }
  if (
    account?.plan === "oauth" &&
    hasCredential(target, profiles, (c) => isSignInCredentialType(normalizeProviderKey(c.type)))
  ) {
    return true;
  }
  return account?.accountPlan === true && hasCredential(target, profiles, (c) => authProfileOnPlan(c));
}
