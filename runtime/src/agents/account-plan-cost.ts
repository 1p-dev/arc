import type { Api, Model } from "@earendil-works/pi-ai";
import type { ProviderAccount } from "../catalog/catalogue-format.js";
import { curatedProviderAccount } from "../catalog/curated-models.js";
import { accountPlanZeroesCost } from "./account-plan-predicate.js";
import { type AuthProfileStore, ensureAuthProfileStore } from "./auth-profiles.js";
import { accountOwnerBillingSetting, supportsOwnerBillingProvider } from "./auth-profiles/owner-billing-read.js";
import { isVirtualAccountProfileId } from "./providers/virtual-account-adapter.js";

/**
 * The cost seam for an account on a plan.
 *
 * A turn a plan serves is recorded at $0 (operator ruling, 2026-09-24). A
 * provider's catalogue file says which of its accounts are on a plan, in its
 * `account` block:
 *
 *   - `plan: "always"`: every account is (ChatGPT Codex, the coding and token
 *     plans); with `planUnlessDeclined`, every account but one the operator
 *     unticked (Ollama Cloud, where an account can also pay per token);
 *   - `plan: "oauth"`: a sign-in is a plan, an API key is per token (Claude
 *     Pro or Max, SuperGrok). A sign-in is an OAuth credential or a static
 *     sign-in token (`type: "token"`, such as a Claude setup token);
 *   - `accountPlan: true`: the provider sells a plan through the same kind of
 *     key as its per-token API, so the connect card asks the operator which one
 *     an account is, and the answer is stored on the credential
 *     (`canon/account-plan.ts`). A stored "on" for a provider whose catalogue
 *     no longer declares the switch prices at the listed rate again, because
 *     the question it answered is no longer asked.
 *
 * A turn such an account serves costs nothing per token, so its model is handed
 * to the provider call with a zero cost, and pi-ai's own pricing
 * (`calculateCost`, reading `model.cost`) then records zero on the message.
 * Everything downstream that reads the message's `usage.cost` -- the usage
 * ledger, the transcript scans, the Usage page -- follows without a change,
 * and the run result's `accountPlan` carries the answer to the re-estimates.
 *
 * The check is made where a model meets the account resolved for it, beside
 * `applyLocalNoAuthHeaderOverride`: each attempt of the embedded runner (so it
 * follows the serving account across failover), an explicit compaction, and
 * the protocol proxy. The store is read only when the answer depends on the
 * account ("oauth" or the switch), so any other provider never pays for the
 * lookup.
 *
 * Kind prices (speech, transcription, realtime, embeddings) are not read by
 * any runtime code yet; whatever reads them first asks `accountPlanZeroesCost`
 * the same question.
 */

/** A complete zero cost: no tiers, so no long-context tier can bring a price back. */
function zeroCost(): Model<Api>["cost"] {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

// The predicate for one credential lives in a leaf module, so the picking
// module can ask it without this one's auth-store import; re-exported here for
// every existing caller.
export { accountPlanZeroesCost };

/** Where the account-plan check reads the auth store from: a store in hand, a shared loader, or `agentDir`. */
export type AccountPlanStoreSource = {
  store?: AuthProfileStore;
  /** Called only when the answer depends on the account; share one across rows to read the store once. */
  loadStore?: () => AuthProfileStore;
  agentDir?: string;
};

/** True when the answer for this provider depends on which account serves it. */
function planDependsOnAccount(account: ProviderAccount | undefined): boolean {
  return account?.plan === "oauth" || account?.accountPlan === true || account?.planUnlessDeclined === true;
}

/**
 * True when the account `auth` resolved serves this provider on a plan: the
 * question `applyAccountPlanCost` asks, for a caller that records the answer
 * rather than pricing a model (the run result, so a later re-estimate prices
 * the run the way its messages were priced).
 *
 * `auth` is the resolution the call used; only its `profileId` is read. Pass
 * the auth store when the caller holds one; otherwise it is loaded from
 * `agentDir`, and only when the answer depends on the account. A caller that
 * prices many rows passes `loadStore` instead, a loader it shares across them,
 * so the store is read once per list rather than once per row (T-1480b818ebe6).
 */
export function accountServesOnPlan(
  provider: string,
  auth: { profileId?: string } | null | undefined,
  source: AccountPlanStoreSource = {},
  modelId?: string,
): boolean {
  const account = curatedProviderAccount(provider);
  const profileId = auth?.profileId;
  const isViaProfile = profileId ? isVirtualAccountProfileId(profileId) : false;
  if (!isViaProfile && account?.plan === "always" && account.planUnlessDeclined !== true) {
    return true;
  }
  const ownerConfigurable = supportsOwnerBillingProvider(provider);
  if (!profileId || (!planDependsOnAccount(account) && !ownerConfigurable && !isViaProfile)) {
    // With no stored account to have declined (an env key), a provider on a
    // plan unless declined stays on it.
    return account?.plan === "always";
  }
  const store =
    source.store ?? source.loadStore?.() ?? ensureAuthProfileStore(source.agentDir, { allowKeychainPrompt: false });
  const profile = store?.profiles?.[profileId];
  // Fail closed when a `:via:` profile is absent from the store so a `plan: "always"` catalogue
  // default can never zero out cost for a deleted/unloaded virtual account.
  if (isViaProfile && !profile) {
    return false;
  }
  return accountPlanZeroesCost(provider, profile, accountOwnerBillingSetting(store, profileId), modelId);
}

/**
 * The model to hand the provider call: with a zero cost when the account that
 * serves it is on a plan (or marked Flat rate / Free by the operator),
 * otherwise the model unchanged (the same object).
 */
export function applyAccountPlanCost<T extends Model<Api>>(
  model: T,
  auth: { profileId?: string } | null | undefined,
  source: AccountPlanStoreSource = {},
): T {
  return accountServesOnPlan(model.provider, auth, source, model.id) ? { ...model, cost: zeroCost() } : model;
}
