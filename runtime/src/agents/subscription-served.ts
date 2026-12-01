// Whether a provider's models are plan-billed here, answered from an auth
// profile store already in hand.
//
// `isSubscriptionServed` in model-billing.ts asks the same question by
// reading the auth store file, which a tool body may do. A caller on the turn
// path may not (scripts/check-turn-path-whole-reads.mjs): the Model Router's
// need tier (agents/model-picks.ts) resolves a model for every Fold summary.
// So this module answers from the store the runtime already holds in memory
// (`ensureAuthProfileStore`), and reads no file. The rule is the account-kind
// canon (canon/account-kind.ts), which both ask: plan-billed exactly when the
// provider's kind is "subscription". `model-billing.test.ts` holds the
// two to the same answer.

import { providerAccountKind } from "../canon/account-kind.js";
import type { OwnerBillingSetting } from "../canon/owner-billing.js";
import { curatedProviderBillingFacts } from "../catalog/curated-models.js";
import { accountKindForCredential } from "./account-plan-predicate.js";
import { accountOwnerBillingSetting } from "./auth-profiles/owner-billing-read.js";

type StoredCredential = { type?: unknown; provider?: unknown; metadata?: Readonly<Record<string, unknown>> };

function normalizeProviderKey(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Every credential in `profiles` that belongs to `target`, with its profile id.
 * A credential belongs to the provider its own `provider` field names; the
 * profile id's prefix counts only for a legacy row that carries none, because
 * ids are operator-nameable.
 */
function storedProfilesOf(
  target: string,
  profiles: Readonly<Record<string, unknown>> | undefined,
): Array<[string, StoredCredential]> {
  if (!target || !profiles || typeof profiles !== "object") {
    return [];
  }
  return Object.entries(profiles).flatMap(([profileId, value]): Array<[string, StoredCredential]> => {
    if (!value || typeof value !== "object") {
      return [];
    }
    const credential = value as StoredCredential;
    const owner = normalizeProviderKey(credential.provider);
    return (owner ? owner === target : normalizeProviderKey(profileId.split(":")[0]) === target)
      ? [[profileId, credential]]
      : [];
  });
}

/**
 * `isSubscriptionServed`, from an auth profile store already in hand: the
 * provider's account kind (canon/account-kind.ts) is "subscription", or an
 * eligible router/custom profile is set to Flat rate (`canon/owner-billing.ts`)
 * for this connection or `modelId`. Availability does not enter: a disabled or
 * cooled account still proves the plan (#524).
 */
export function isSubscriptionServedByStore(
  provider: string,
  store:
    | {
        profiles?: Readonly<Record<string, unknown>>;
        ownerBilling?: Readonly<Record<string, OwnerBillingSetting>>;
      }
    | undefined,
  modelId?: string,
): boolean {
  const target = normalizeProviderKey(provider);
  const profiles = storedProfilesOf(target, store?.profiles);
  if (profiles.length === 0) {
    return providerAccountKind(curatedProviderBillingFacts(target), []) === "subscription";
  }
  for (const [profileId, stored] of profiles) {
    const kind = accountKindForCredential(target, stored, accountOwnerBillingSetting(store, profileId), modelId);
    if (kind === "subscription") {
      return true;
    }
  }
  return false;
}
