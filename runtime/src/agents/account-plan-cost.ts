import type { Api, Model } from "@earendil-works/pi-ai";
import { authProfileOnPlan } from "../canon/account-plan.js";
import { curatedProviderAccount } from "../catalog/curated-models.js";
import { type AuthProfileStore, ensureAuthProfileStore } from "./auth-profiles.js";

/**
 * The cost seam for an account on a plan.
 *
 * A provider's catalogue file may declare `account.accountPlan`: the provider
 * sells a plan (a flat fee with a quota) through the same kind of key as its
 * per-token API, so the connect card asks the operator which one an account
 * is, and the answer is stored on the credential (`canon/account-plan.ts`).
 * A turn that account serves costs nothing per token, so its model is handed
 * to the provider call with a zero cost, and pi-ai's own pricing
 * (`calculateCost`, reading `model.cost`) then records zero on the message.
 * Everything downstream that reads the message's `usage.cost` -- the usage
 * ledger, the transcript scans, the Usage page -- follows without a change.
 *
 * Both halves must hold: the catalogue must declare the switch for the
 * provider, and the operator must have marked the account on. A stored "on"
 * for a provider whose catalogue no longer declares the switch prices at the
 * listed rate again, because the question it answered is no longer asked.
 *
 * The check is made where a model meets the account resolved for it, beside
 * `applyLocalNoAuthHeaderOverride`: each attempt of the embedded runner (so it
 * follows the serving account across failover), an explicit compaction, and
 * the protocol proxy. The store is read only when the catalogue declares the
 * switch, so a provider without one never pays for the lookup.
 *
 * Kind prices (speech, transcription, realtime, embeddings) are not read by
 * any runtime code yet; whatever reads them first asks `accountPlanZeroesCost`
 * the same question.
 */

/** A complete zero cost: no tiers, so no long-context tier can bring a price back. */
function zeroCost(): Model<Api>["cost"] {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

/**
 * True when turns this credential serves on this provider cost nothing per
 * token: the provider's catalogue declares the plan switch, and the operator
 * marked the account on.
 */
export function accountPlanZeroesCost(
  provider: string,
  credential: { metadata?: Readonly<Record<string, unknown>> } | undefined, // secret-scan-ok -- typed runtime value, not a literal secret
): boolean {
  return curatedProviderAccount(provider)?.accountPlan === true && authProfileOnPlan(credential);
}

/**
 * True when the account `auth` resolved serves this provider on a plan: the
 * question `applyAccountPlanCost` asks, for a caller that records the answer
 * rather than pricing a model (the run result, so a later re-estimate prices
 * the run the way its messages were priced).
 *
 * `auth` is the resolution the call used; only its `profileId` is read. Pass
 * the auth store when the caller holds one; otherwise it is loaded from
 * `agentDir`, and only when the provider declares the switch.
 */
export function accountServesOnPlan(
  provider: string,
  auth: { profileId?: string } | null | undefined,
  source: { store?: AuthProfileStore; agentDir?: string } = {},
): boolean {
  const profileId = auth?.profileId;
  if (!profileId || curatedProviderAccount(provider)?.accountPlan !== true) {
    return false;
  }
  const store = source.store ?? ensureAuthProfileStore(source.agentDir, { allowKeychainPrompt: false });
  return accountPlanZeroesCost(provider, store?.profiles?.[profileId]);
}

/**
 * The model to hand the provider call: with a zero cost when the account that
 * serves it is on a plan, otherwise the model unchanged (the same object).
 */
export function applyAccountPlanCost<T extends Model<Api>>(
  model: T,
  auth: { profileId?: string } | null | undefined,
  source: { store?: AuthProfileStore; agentDir?: string } = {},
): T {
  return accountServesOnPlan(model.provider, auth, source) ? { ...model, cost: zeroCost() } : model;
}
