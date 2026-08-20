/**
 * Displacement notices: when the run serves a model OTHER than the one the
 * selection named, is that news, and what does the card say?
 *
 * Ruling 25 (operator, 2026-08-20, verbatim): "no, we dont need to see
 * ignored models in general (hence ignored)" then "yes, unless you pinned it".
 *
 * - A chain resolving past an operator-IGNORED model on a DEFAULT (inherited)
 *   selection is SILENT: the operator's own ignore is never news.
 * - The card shows only when the chat is PINNED to (or the user EXPLICITLY
 *   picked) the displaced model and is not getting it, and then it shows on
 *   every turn until they change the model (ruling 24's logic).
 * - Everything else -- faults, a switched-off provider, an allowlist or
 *   catalogue refusal -- keeps today's behaviour.
 *
 * The decision lives at EMISSION (commands/agent.ts), the one place that knows
 * both why the selection was routed around and what kind of selection it was;
 * the render side reads nothing it cannot see in the event. The second line of
 * the card is owned HERE as a complete sentence (`detail`) so no surface ever
 * composes prose from a cause code again: "you've ignored X" printed for a
 * switched-off provider was exactly that defect (2026-08-20 evening).
 *
 * `SILENT_ON_DEFAULT` is the parametric part: whether a switched-off provider's
 * displacement is also silent on a default chat is an open operator question;
 * either answer is one line here.
 */

import type { RouteDroppedModel } from "../agents/routing/router.js";

/** How the displaced model came to be the selection. */
export type DisplacementSelection = "default" | "pinned" | "explicit";

/**
 * WHY the selection is being routed around: every route-compile drop reason,
 * plus the run-primary refusals that displace a pin.
 */
export type DisplacementReason =
  | RouteDroppedModel["reason"]
  | "provider_switched_off"
  | "model_ignored"
  | "not_allowed";

/** Operator-intent reasons whose displacement is not news on a default chat. */
const SILENT_ON_DEFAULT: ReadonlySet<DisplacementReason> = new Set<DisplacementReason>([
  "operator_ignored",
  "model_ignored",
]);

/** The operator's own decision (calm substitution framing), as opposed to a fault. */
export function isOperatorIntentDisplacement(reason: DisplacementReason): boolean {
  return (
    reason === "operator_ignored" ||
    reason === "model_ignored" ||
    reason === "provider_disabled" ||
    reason === "provider_switched_off"
  );
}

/** Ruling 25 in one predicate: is routing around this selection news? */
export function shouldAnnounceDisplacement(params: {
  reason: DisplacementReason;
  selection: DisplacementSelection;
}): boolean {
  if (params.selection !== "default") {
    return true;
  }
  return !SILENT_ON_DEFAULT.has(params.reason);
}

/**
 * The card's second line for an operator-intent displacement: a COMPLETE,
 * capitalised sentence naming the model, no trailing full stop (the transcript
 * text adds its own). Undefined for faults, which keep the recovery framing.
 */
export function formatDisplacementDetail(params: {
  reason: DisplacementReason;
  /** Provider-qualified model ref, e.g. `openai-codex/gpt-5.6-terra`. */
  from: string;
}): string | undefined {
  switch (params.reason) {
    case "operator_ignored":
    case "model_ignored":
      return `You've ignored ${params.from}`;
    case "provider_disabled":
    case "provider_switched_off":
      return `You've switched off the provider of ${params.from}`;
    default:
      return undefined;
  }
}
