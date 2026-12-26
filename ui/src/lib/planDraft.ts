import type { PlanAnswer, PlanQuestion } from "@/lib/planQuestion";
import type { RoutingKind } from "@/lib/provider-kinds";

/**
 * What the person has moved while the plan question is open in an account's
 * window, and what the switches show because of it. Nothing here is saved: a
 * button sends every use as it stands.
 *
 * Moving the plan switch puts the uses back to where that answer starts them,
 * except one the person switched off by hand, which stays off until they
 * switch it on again.
 */
export interface PlanDraft {
  /** The answer they chose; absent until they move the plan switch. */
  onPlan?: boolean;
  /** The uses they moved, and where to. */
  byHand: Partial<Record<RoutingKind, boolean>>;
}

export const UNTOUCHED_DRAFT: PlanDraft = { byHand: {} };

export function movePlan(draft: PlanDraft, onPlan: boolean): PlanDraft {
  const switchedOff = Object.entries(draft.byHand).filter(([, on]) => on === false);
  return { onPlan, byHand: Object.fromEntries(switchedOff) as PlanDraft["byHand"] };
}

export function moveUse(draft: PlanDraft, kind: RoutingKind, on: boolean): PlanDraft {
  return { ...draft, byHand: { ...draft.byHand, [kind]: on } };
}

/** The uses that start on with an answer to the open question: the runtime's own two lists. */
export function questionStarts(question: PlanQuestion, onPlan: boolean): RoutingKind[] {
  return onPlan ? question.onKinds : question.offKinds;
}

/**
 * The uses that start on with a corrected answer. A correction never switches
 * a use on by itself: the uses on now stay on, except that without a plan one
 * another plan covers goes off.
 */
export function correctionStarts(
  saved: Pick<PlanAnswer, "onPlan" | "coveredBy">,
  onNow: readonly RoutingKind[],
  onPlan: boolean,
): RoutingKind[] {
  return saved.onPlan && !onPlan ? onNow.filter((kind) => !saved.coveredBy[kind]) : [...onNow];
}

/** The uses whose switches stand on: where they start, then what the person moved. */
export function usesOn(
  kinds: readonly RoutingKind[],
  starts: readonly RoutingKind[],
  draft: PlanDraft,
): RoutingKind[] {
  return kinds.filter((kind) => draft.byHand[kind] ?? starts.includes(kind));
}
