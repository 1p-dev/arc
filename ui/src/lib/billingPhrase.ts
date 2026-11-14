/**
 * How a row bills, in the five phrases of the routing experience (section 05
 * of the routable-model-lists plan). Every place that lists or chooses a model
 * or an account shows one of them, so the product says the same thing about
 * the same row everywhere.
 *
 * The phrase is a fact of the row (the model on its account, for one kind) and
 * its owner is the runtime's canon; this is the UI's copy of the words and of
 * which phrases can add to a bill. A page takes the phrase from the runtime's
 * answer and never works it out from an account's kind. Pinned to the canon by
 * a parity test beside it once the canon file lands (lane 1).
 *
 * Imports nothing, so a parity test can load it directly.
 */

export type BillingPhrase = "in_plan" | "included" | "free" | "per_use" | "plan_extra";

export const BILLING_PHRASES: readonly BillingPhrase[] = ["in_plan", "included", "free", "per_use", "plan_extra"];

export const BILLING_LABELS: Readonly<Record<BillingPhrase, string>> = {
  in_plan: "In your plan",
  included: "Included",
  free: "Free",
  per_use: "Pay per use",
  plan_extra: "Plan, can cost extra",
};

export const BILLING_MEANINGS: Readonly<Record<BillingPhrase, string>> = {
  in_plan: "A subscription serves it inside the plan.",
  included: "Player One provides it.",
  free: "A keyless or local provider serves it.",
  per_use: "An API key serves it, and the provider bills each use.",
  plan_extra: "A subscription serves it, but this use is charged apart from the plan, or the account is drawing on paid extra usage.",
};

/** True for the two phrases that can add to a bill. Switching one of these on asks once. */
export function billingCanCost(phrase: BillingPhrase | undefined): boolean {
  return phrase === "per_use" || phrase === "plan_extra";
}

export function billingTitle(phrase: BillingPhrase): string {
  return `${BILLING_LABELS[phrase]}: ${BILLING_MEANINGS[phrase]}`;
}
