/**
 * Which Player One AI plan's model the install offers now (A-1201-11): its plan id, or undefined. A leaf, so the
 * auth order (`auth-profiles/order.ts`) can read it without the catalogue's import graph; written only by
 * `applyPlayerOnePlanModel` (`player-one-plan-models.ts`).
 *
 * While a plan's model is on offer, the plan row is Player One Provider's only row (the catalogue overlay replaces the
 * curated rows), and only that plan's account may serve it: it sends that plan's real model id, which another plan's
 * key may not hold (trust review of #782, P3-1), and it is priced at $0, which an operator's own key of the provider
 * is not (it bills per use). So every other account of the provider leaves the order.
 */
import { PLAYER_ONE_PLAN_PROVIDER_ID, playerOnePlanProfileId } from "../../canon/player-one-plans.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

const held = resolveGlobalSingleton<{ planId: string | undefined }>(
  Symbol.for("player-one.playerOnePlanIdInUse"),
  () => ({ planId: undefined }),
);

export function setPlayerOnePlanIdInUse(planId: string | undefined): void {
  held.planId = planId;
}

export function playerOnePlanIdInUse(): string | undefined {
  return held.planId;
}

/** The account that alone serves Player One Provider now: the in-use plan's, or undefined with no plan model on offer. */
export function playerOnePlanRowAccount(provider: string): string | undefined {
  const planId = held.planId;
  return planId && provider.trim().toLowerCase() === PLAYER_ONE_PLAN_PROVIDER_ID
    ? playerOnePlanProfileId(planId)
    : undefined;
}

/**
 * A provider's account order as the plan row allows it: for Player One Provider while a plan's model is on offer, the
 * in-use plan's account alone (or none, so the row fails like any row with no usable account); otherwise as it is.
 */
export function planRowAccounts(provider: string, profileIds: readonly string[]): string[] {
  const only = playerOnePlanRowAccount(provider);
  return only ? profileIds.filter((profileId) => profileId === only) : [...profileIds];
}

/** True when `profileId` may serve `provider` now: always, but for Player One Provider's plan row (`planRowAccounts`). */
export function mayServePlanRow(provider: string, profileId: string): boolean {
  const only = playerOnePlanRowAccount(provider);
  return !only || profileId === only;
}
