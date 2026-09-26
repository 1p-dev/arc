// Whether a provider's models are plan-billed here, answered from an auth
// profile store already in hand.
//
// `isSubscriptionServed` in tools/model-billing.ts asks the same question by
// reading the auth store file, which a tool body may do. A caller on the turn
// path may not (scripts/check-turn-path-whole-reads.mjs): the Model Router's
// need tier (agents/model-picks.ts) resolves a model for every Fold summary.
// So this module answers from the store the runtime already holds in memory
// (`ensureAuthProfileStore`), and reads no file. The rule is the account-kind
// canon (canon/account-kind.ts), which both ask: plan-billed exactly when the
// provider's kind is "subscription". `tools/model-billing.test.ts` holds the
// two to the same answer.

import { providerAccountKind } from "../canon/account-kind.js";
import { credentialPlanFacts } from "../canon/account-plan.js";
import { curatedProviderBillingFacts } from "../catalog/curated-models.js";

type StoredCredential = { type?: unknown; provider?: unknown; metadata?: Readonly<Record<string, unknown>> };

function normalizeProviderKey(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Every credential in `profiles` that belongs to `target`. A credential
 * belongs to the provider its own `provider` field names; the profile id's
 * prefix counts only for a legacy row that carries none, because ids are
 * operator-nameable.
 */
function credentialsOf(target: string, profiles: Readonly<Record<string, unknown>> | undefined): StoredCredential[] {
  if (!target || !profiles || typeof profiles !== "object") {
    return [];
  }
  return Object.entries(profiles).flatMap(([profileId, value]) => {
    if (!value || typeof value !== "object") {
      return [];
    }
    const credential = value as StoredCredential;
    const owner = normalizeProviderKey(credential.provider);
    return (owner ? owner === target : normalizeProviderKey(profileId.split(":")[0]) === target) ? [credential] : [];
  });
}

/**
 * `isSubscriptionServed`, from an auth profile store already in hand: the
 * provider's account kind (canon/account-kind.ts) is "subscription". That is
 * the catalogue's `account.plan` "always" (with `planUnlessDeclined`, unless
 * every stored profile of the provider declined it); "oauth" with any stored
 * sign-in of the provider; or `account.accountPlan` with any stored profile of
 * the provider marked on. Availability does not enter: a disabled or cooled
 * account still proves the plan (#524).
 */
export function isSubscriptionServedByStore(
  provider: string,
  store: { profiles?: Readonly<Record<string, unknown>> } | undefined,
): boolean {
  const target = normalizeProviderKey(provider);
  const held = credentialsOf(target, store?.profiles).map((stored) => credentialPlanFacts(stored));
  return providerAccountKind(curatedProviderBillingFacts(target), held) === "subscription";
}
