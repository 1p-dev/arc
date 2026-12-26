import { isOperatorIntentDisplacement } from "../../canon/displacement.js";
import type { RouteDroppedModel } from "./router.js";

/**
 * How a dropped chain entry is described to the operator.
 *
 * This lives beside the reason union rather than at the call site so the
 * vocabulary and its rendering cannot drift apart: the map is exhaustive over
 * the union, so adding a reason without deciding what it SAYS is a type error
 * rather than an `undefined` in a transition card.
 *
 * Tone is load-bearing, not cosmetic. Operator intent must read calm and
 * broken must read broken -- an operator who deliberately ignored a model and
 * is then told "model not found" reads a working fallback as an outage, which
 * is exactly what happened on 2026-08-20 (#496).
 */
// Sentence-cased as a family (operator, 2026-08-20): these render as the
// line of a card the operator reads as a message, so they start capitalised.
const ROUTE_DROP_REASON_TEXT: Record<RouteDroppedModel["reason"], string> = {
  not_in_catalog: "Not in the model catalogue",
  flagged_unavailable: "Model not found",
  operator_ignored: "Ignored by you",
  unparseable: "Invalid model reference",
  provider_not_connected: "Provider not connected",
  provider_disabled: "Switched off by you",
  account_not_routable: "Its accounts are used only when you pick them",
  model_not_routable: "Switched off for chat by you",
  account_removed: "Its account was removed",
  router_name: "Names the router, not one of its accounts",
  not_used_in_arc: "Not used in Arc (switched off in its account window)",
};

/**
 * WHY the primary was replaced, at the grain the framing needs: the operator's
 * own decision gets a calm substitution notice; everything else keeps the
 * recovery framing. Deliberately two framings, not one per reason -- the tone
 * split is intent-vs-fault, exactly where the availability doctrine keys it.
 */
export function routeDropCause(reason: RouteDroppedModel["reason"]): "operator_intent" | undefined {
  return isOperatorIntentDisplacement(reason) ? "operator_intent" : undefined;
}

/**
 * A model the operator allowed whose account bills and was never allowed for chat (canon `needsOk`): not "used only
 * when you pick them", which reads as the operator's own choice, but waiting for their OK, and where to give it.
 */
export const NEEDS_OK_DROP_TEXT = "Needs your OK: its account was never allowed for chat, and it bills";

export function formatRouteDropReason(reason: RouteDroppedModel["reason"], opts?: { needsOk?: boolean }): string {
  return reason === "account_not_routable" && opts?.needsOk ? NEEDS_OK_DROP_TEXT : ROUTE_DROP_REASON_TEXT[reason];
}
