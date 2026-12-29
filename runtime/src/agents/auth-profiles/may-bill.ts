/**
 * Whether one stored account may add to a bill, for the sentences that warn of one. Words only: whether an account is
 * used by itself, and whether it waits for the operator's yes, is `storedProfileCanBill`'s answer.
 *
 * The two differ for a plan when nothing says whether usage past it bills. It is used as a plan, and a sentence about it
 * still says that it may bill per use. The account's own stored answer always wins. With none, the bill is left out on
 * the operator's own Flat rate or Free, or where the catalogue has `overage: "none"` for the plan, which its file states
 * only from the provider's published terms, with the page beside it.
 */

import { paidExtraAnswered, phraseCanBill } from "../../canon/billing-phrase.js";
import { curatedProviderBilling } from "../../catalog/curated-models.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { resolveStoredProfileOwnerBilling } from "./owner-billing-read.js";
import { billingPhraseOfStoredProfile } from "./routability.js";
import type { AuthProfileStore } from "./types.js";

export type StoredProfileBill = "bills" | "may_bill" | "cannot_bill";

export function storedProfileBill(
  store: AuthProfileStore,
  profileId: string,
  modelId?: string,
  provider?: string,
): StoredProfileBill {
  const phrase = billingPhraseOfStoredProfile(store, profileId, modelId, provider);
  if (phraseCanBill(phrase)) {
    return "bills";
  }
  const credential = store.profiles?.[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  if (
    phrase !== "in_your_plan" ||
    paidExtraAnswered(credential) ||
    resolveStoredProfileOwnerBilling(store, profileId, modelId).mode !== "not_set"
  ) {
    return "cannot_bill";
  }
  // The plan the model runs on: its own provider when that shares this account's key, else the account's.
  const own = credential?.provider ?? "";
  const plan = provider && normalizeProviderIdForAuth(provider) === normalizeProviderIdForAuth(own) ? provider : own;
  return curatedProviderBilling(plan)?.overage === "none" ? "cannot_bill" : "may_bill";
}

export type PlanOverageRisk = "charges" | "unknown";

/**
 * Whether a stored plan account reading "In your plan" can still charge extra beyond the plan:
 * - `"charges"` when the catalogue marks per-token overage (`overage: "per-token"`);
 * - `"unknown"` when `storedProfileBill` says `"may_bill"` and the catalogue declares no `overage` for that plan;
 * - `undefined` once the account's own answer is known, its billing phrase already bills, or `overage` is `"none"`.
 */
export function storedProfilePlanOverage(store: AuthProfileStore, profileId: string): PlanOverageRisk | undefined {
  if (storedProfileBill(store, profileId) !== "may_bill") {
    return undefined;
  }
  const ownProvider = store.profiles?.[profileId]?.provider ?? "";
  return curatedProviderBilling(ownProvider)?.overage === "per-token" ? "charges" : "unknown";
}
