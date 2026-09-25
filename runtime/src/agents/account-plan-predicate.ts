/**
 * Whether one credential's turns on a provider cost nothing per token: the
 * account-plan predicate itself, for one account (agents/account-plan-cost.ts
 * prices a model with it; agents/model-picks.ts ranks a pick by need with it).
 *
 * A leaf on purpose: it reads the catalogue and the credential it is handed,
 * never the auth profile store, so the picking module can ask it without
 * pulling the auth-profiles barrel (and, through it, the config module) into
 * the router's import graph.
 */

import { authProfileDeclinedPlan, authProfileOnPlan, isSignInCredentialType } from "../canon/account-plan.js";
import { curatedProviderAccount } from "../catalog/curated-models.js";

/**
 * True when turns this credential serves on this provider cost nothing per
 * token: the provider's catalogue says every account is on a plan; or that a
 * sign-in is one, and this credential is a sign-in (OAuth, or a static sign-in
 * token such as a Claude setup token); or it declares the per-account switch,
 * and the operator marked this account on.
 */
export function accountPlanZeroesCost(
  provider: string,
  credential: { type?: unknown; metadata?: Readonly<Record<string, unknown>> } | undefined, // secret-scan-ok -- typed runtime value, not a literal secret
): boolean {
  const account = curatedProviderAccount(provider);
  if (account?.plan === "always") {
    return !(account.planUnlessDeclined === true && authProfileDeclinedPlan(credential));
  }
  if (account?.plan === "oauth" && isSignInCredentialType(credential?.type)) {
    return true;
  }
  return account?.accountPlan === true && authProfileOnPlan(credential);
}
