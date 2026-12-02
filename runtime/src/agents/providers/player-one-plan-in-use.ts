/**
 * Which Player One AI plan's model the install offers now (A-1201-11): its plan id, or undefined. A leaf, so the
 * auth order (`auth-profiles/order.ts`) can read it without the catalogue's import graph; written only by
 * `applyPlayerOnePlanModel` (`player-one-plan-models.ts`).
 *
 * The plan row sends that plan's real model id on the wire, so only that plan's account may serve it: another plan's
 * key may hold another model, or none (trust review of #782, P3-1).
 */
import { playerOnePlanIdOfProfile } from "../../canon/player-one-plans.js";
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

/**
 * The profile ids without the plan accounts of plans other than the one in use, in their order. Every other profile,
 * an operator's own Player One Provider key included, is kept; with no plan model in use, all are.
 */
export function withoutOtherPlanAccounts(profileIds: readonly string[]): string[] {
  const inUse = held.planId;
  if (!inUse) {
    return [...profileIds];
  }
  return profileIds.filter((profileId) => {
    const planId = playerOnePlanIdOfProfile(profileId);
    return planId === undefined || planId === inUse;
  });
}
