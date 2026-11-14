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

/**
 * The runtime's ids for the five phrases (its canon `billing-phrase.ts`), as
 * `models.purposes` and the other answers carry them, to this copy's. A page
 * reads a row's phrase through `billingPhraseFromWire` once, where the row
 * becomes a list row. Pinned to the canon by the runtime's
 * `canon/billing-phrase.ui-parity.test.ts`.
 */
export const BILLING_PHRASE_FROM_WIRE = {
  in_your_plan: "in_plan",
  included: "included",
  free: "free",
  pay_per_use: "per_use",
  plan_can_cost_extra: "plan_extra",
} as const satisfies Readonly<Record<string, BillingPhrase>>;

export type WireBillingPhrase = keyof typeof BILLING_PHRASE_FROM_WIRE;

/** A phrase as the runtime sent it, in this copy's ids; undefined for none, or for one this build does not know. */
export function billingPhraseFromWire(value: string | undefined): BillingPhrase | undefined {
  return value !== undefined && Object.hasOwn(BILLING_PHRASE_FROM_WIRE, value)
    ? BILLING_PHRASE_FROM_WIRE[value as WireBillingPhrase]
    : undefined;
}
