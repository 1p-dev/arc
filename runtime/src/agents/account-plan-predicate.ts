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

import { type AccountKind, accountKindOf } from "../canon/account-kind.js";
import { credentialPlanFacts } from "../canon/account-plan.js";
import { curatedProviderBillingFacts } from "../catalog/curated-models.js";

/**
 * True when turns this credential serves on this provider cost nothing per
 * token: the account's kind (canon/account-kind.ts) is "subscription". The
 * provider's catalogue says every account is on a plan (unless this one
 * declined it, where accounts may); or that a sign-in is one, and this
 * credential is a sign-in (OAuth, or a static sign-in token such as a Claude
 * setup token); or it declares the per-account switch, and the operator marked
 * this account on. The credential's type is read trimmed and lower-cased, as
 * the subscription lookups read it.
 */
export function accountPlanZeroesCost(
  provider: string,
  credential: { type?: unknown; metadata?: Readonly<Record<string, unknown>> } | undefined, // secret-scan-ok -- typed runtime value, not a literal secret
): boolean {
  return accountKindForCredential(provider, credential) === "subscription";
}

/**
 * The kind of ONE account of a provider ("api", "subscription" or
 * "included", canon/account-kind.ts): the account a providers row, a card or
 * a pick names. Undefined when the catalogue has no file for the provider.
 * `credential` undefined is an account that states nothing (an env key).
 */
export function accountKindForCredential(
  provider: string,
  credential: { type?: unknown; metadata?: Readonly<Record<string, unknown>> } | undefined, // secret-scan-ok -- typed runtime value, not a literal secret
): AccountKind | undefined {
  // A sign-in held on a computer (canon `machine-sign-in.ts`) is the person's own plan, used only by its own harness:
  // it is a subscription whatever its provider's catalogue says, and never bills.
  if (credential?.type === "machine") {
    return "subscription";
  }
  return accountKindOf(curatedProviderBillingFacts(provider), credential ? credentialPlanFacts(credential) : undefined);
}
