import type { Api, Model } from "@earendil-works/pi-ai";
import { applyAccountPlanCost, type AccountPlanStoreSource } from "../agents/account-plan-cost.js";

/**
 * Prices a wire model for the account that actually served the call, starting from `unpricedCost`
 * when `applyAccountPlanCost` previously zeroed `model.cost` for another account.
 *
 * Kept in its own pure leaf so gateway tests mocking `protocol-proxy-inference.js` never lose it.
 */
export function priceProtocolProxyModel<T extends Model<Api>>(
  model: T,
  profileId: string | undefined,
  source: AccountPlanStoreSource,
  unpricedCost?: Model<Api>["cost"],
): T {
  const base = unpricedCost ? { ...model, cost: unpricedCost } : model;
  return applyAccountPlanCost(base, { profileId }, source);
}
