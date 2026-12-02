/**
 * Removing a Player One AI plan account (A-1201-11): `onboard.auth.remove` removes nothing and answers
 * `player_one_plan_remove_confirm` with the runtime's own words, since Player One AI may be the only AI. The same
 * call sent again with `confirmPlayerOnePlanRemove: true` removes it, and the removal holds
 * (`runtime/src/gateway/server-methods/onboard.ts`). A confirm, never a refusal.
 */

export const PLAYER_ONE_PLAN_REMOVE_CONFIRM_CODE = "player_one_plan_remove_confirm";

export type PlayerOnePlanRemoveAsk = { message: string };

/** The plan confirm a refused removal asked for, or undefined for anything else. */
export function playerOnePlanRemoveAskOf(res: {
  ok: boolean;
  error?: { code?: string; message?: string };
}): PlayerOnePlanRemoveAsk | undefined {
  if (res.ok || res.error?.code !== PLAYER_ONE_PLAN_REMOVE_CONFIRM_CODE) return undefined;
  return { message: typeof res.error.message === "string" ? res.error.message : "" };
}
