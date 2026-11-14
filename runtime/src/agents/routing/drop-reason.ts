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
  account_not_routable: "Its accounts are kept out of automatic use",
  model_not_routable: "Kept out of automatic use by you",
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

export function formatRouteDropReason(reason: RouteDroppedModel["reason"]): string {
  return ROUTE_DROP_REASON_TEXT[reason];
}
