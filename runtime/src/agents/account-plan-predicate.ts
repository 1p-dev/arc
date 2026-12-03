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
import {
  type OwnerBillingSetting,
  ownerBillingToAccountKind,
  ownerBillingZeroesCost,
  resolveOwnerBilling,
} from "../canon/owner-billing.js";
import { isPlayerOnePlanCredential, PLAYER_ONE_PLAN_PROVIDER_ID } from "../canon/player-one-plans.js";
import { curatedProviderBillingFacts } from "../catalog/curated-models.js";

/** Minimal credential shape inspected by the leaf account-plan predicates. */
export type AccountPlanCredentialLike = {
  type?: unknown;
  metadata?: Readonly<Record<string, unknown>>;
  accountKind?: unknown;
  via?: unknown;
};

/**
 * Parse a virtual account's stored canon `AccountKind` (`"api" | "subscription" | "included"`).
 * Fails closed to `"api"` when missing or invalid (including `"api_key"` or unknown strings)
 * so a malformed virtual account can never bypass billing holds or zero out billable cost.
 */
function parseVirtualAccountKind(raw: unknown): AccountKind {
  if (raw === "subscription" || raw === "api" || raw === "included") {
    return raw;
  }
  return "api";
}

/**
 * True when turns this credential serves on this provider cost nothing per
 * token: the account's kind (canon/account-kind.ts) is "subscription" or
 * "included" (a Player One AI plan account, which comes with the plan), or the
 * operator set this router/custom connection (or model) to Flat rate or Free
 * (`canon/owner-billing.ts`).
 */
export function accountPlanZeroesCost(
  provider: string,
  credential: AccountPlanCredentialLike | undefined, // secret-scan-ok -- typed runtime value, not a literal secret
  ownerBilling?: OwnerBillingSetting,
  modelId?: string,
): boolean {
  if (ownerBilling) {
    const resolved = resolveOwnerBilling(ownerBilling, modelId);
    if (resolved.mode !== "not_set") {
      return ownerBillingZeroesCost(resolved.mode);
    }
  }
  const kind = accountKindForCredential(provider, credential, ownerBilling, modelId);
  return kind === "subscription" || kind === "included";
}

/**
 * The kind of ONE account of a provider ("api", "subscription" or
 * "included", canon/account-kind.ts): the account a providers row, a card or
 * a pick names. Undefined when the catalogue has no file for the provider and
 * no API key or owner-billing setting decides it.
 */
export function accountKindForCredential(
  provider: string,
  credential: AccountPlanCredentialLike | undefined, // secret-scan-ok -- typed runtime value, not a literal secret
  ownerBilling?: OwnerBillingSetting,
  modelId?: string,
): AccountKind | undefined {
  // A sign-in held on a computer (canon `machine-sign-in.ts`) is the person's own plan, used only by its own harness:
  // it is a subscription whatever its provider's catalogue says, and never bills.
  if (credential?.type === "machine") {
    return "subscription";
  }
  // A Player One AI plan account comes with the plan (trust review of #782, P1-2): "Included", whatever its
  // provider's catalogue says of the keys an operator pastes. Keyed on the plan account's own credential alone.
  if (isPlanProvider(provider) && isPlayerOnePlanCredential(credential)) {
    return "included";
  }
  // A virtual account backed by a VirtualAccountAdapter (`credential.via`) carries its real canon
  // `accountKind` (`"subscription" | "api" | "included"`). Missing or invalid values fail closed to `"api"`.
  const hasVia = credential !== undefined && credential.via !== undefined && credential.via !== null;
  const base = hasVia
    ? parseVirtualAccountKind(credential.accountKind)
    : accountKindOf(
        curatedProviderBillingFacts(provider),
        credential ? credentialPlanFacts(credential) : undefined,
      );
  if (ownerBilling) {
    const resolved = resolveOwnerBilling(ownerBilling, modelId);
    if (resolved.mode !== "not_set") {
      return ownerBillingToAccountKind(resolved.mode, base);
    }
  }
  return base;
}

/** True when `provider` names Player One Provider, the plan accounts' provider. */
function isPlanProvider(provider: string): boolean {
  return provider.trim().toLowerCase() === PLAYER_ONE_PLAN_PROVIDER_ID;
}
