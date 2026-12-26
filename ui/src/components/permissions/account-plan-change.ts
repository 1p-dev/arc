import { USED_FOR_WORDS, coveredWords, listSentence, midSentence } from "@/components/settings/used-for/usedForWords";
import { questionStarts } from "@/lib/planDraft";
import { planWordsFor, type PlanQuestion } from "@/lib/planQuestion";
import { ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";
import type { AccountPlaceChange } from "./AccountPlaceTerms";

/** An `account-place` card that also asks whether the account is on a plan. */
export type AccountPlanChange = AccountPlaceChange & { planQuestion: PlanQuestion };

export function asksForPlan(change: { kind: string }): change is AccountPlanChange {
  return change.kind === "account-place" && (change as AccountPlaceChange).planQuestion !== undefined;
}

/** What Allow means where each use isn't charged, or the plan switch already says how it is. */
export const ALLOW_MEANS =
  "Once you allow it, Arc may use it without asking. You can turn the account off on the Accounts page at any time.";

/** The card's uses that go on with an answer, in the card's order. */
export function usesWithAnswer(change: AccountPlanChange, onPlan: boolean): RoutingKind[] {
  const starts = questionStarts(change.planQuestion, onPlan);
  return change.kinds.filter((kind) => starts.includes(kind));
}

/** What a use's row says with an answer: used automatically, or only when picked and which plan covers it. */
export function noteOf(
  change: AccountPlanChange,
  kind: RoutingKind,
  onPlan: boolean,
  nameOf: (profileId: string) => string | undefined,
): string {
  if (usesWithAnswer(change, onPlan).includes(kind)) return USED_FOR_WORDS.on;
  const coveredBy = onPlan ? undefined : change.planQuestion.coveredBy[kind];
  return coveredBy ? coveredWords(kind, coveredBy, nameOf) : USED_FOR_WORDS.off;
}

/** What an approved card says once it is answered: the answer, and what Arc does with it. */
export function planOutcome(change: AccountPlanChange, onPlan: boolean): { label: string; what: string } {
  const words = planWordsFor(change.planQuestion.words, change.label);
  const answered = onPlan ? words.answeredOn : words.answeredOff;
  const uses = usesWithAnswer(change, onPlan).map((kind) => midSentence(ROUTING_KIND_LABELS[kind]));
  return uses.length > 0
    ? { label: `Approved, ${answered}`, what: `Arc uses the account ${change.label} by itself for ${listSentence(uses)}` }
    : { label: `Saved, ${answered}`, what: `${change.label} is used only when you pick it` };
}
