/**
 * How a row bills, in the five phrases of the routing experience (section 05
 * of the routable-model-lists plan). Every place that lists or chooses a model
 * or an account shows one of them, so the product says the same thing about
 * the same row everywhere.
 *
 * The phrase is a fact of the row (the model on its account, for one kind) and
 * its owner is the runtime's canon (`runtime/src/canon/billing-phrase.ts`).
 * This is the UI's copy of its ids, its words and which phrases can add to a
 * bill: the ids are the canon's, so a phrase on the wire is the phrase the page
 * draws, with no table between them. Pinned to the canon by
 * `runtime/src/canon/billing-phrase.ui-parity.test.ts`. A page takes the phrase
 * from the runtime's answer and never works it out from an account's kind.
 *
 * Imports nothing, so the parity test can load it directly.
 */

export const BILLING_PHRASES = ["in_your_plan", "included", "free", "pay_per_use", "plan_can_cost_extra"] as const;

export type BillingPhrase = (typeof BILLING_PHRASES)[number];

export const BILLING_LABELS: Readonly<Record<BillingPhrase, string>> = {
  in_your_plan: "In your plan",
  included: "Included",
  free: "Free",
  pay_per_use: "Pay per use",
  plan_can_cost_extra: "Plan, can cost extra",
};

export const BILLING_MEANINGS: Readonly<Record<BillingPhrase, string>> = {
  in_your_plan: "A subscription serves it inside the plan.",
  included: "Player One provides it.",
  free: "A keyless or local provider serves it.",
  pay_per_use: "An API key serves it, and the provider bills each use.",
  plan_can_cost_extra:
    "A subscription serves it, but this use is charged apart from the plan, or the account is drawing on paid extra usage.",
};

export function isBillingPhrase(value: unknown): value is BillingPhrase {
  return typeof value === "string" && (BILLING_PHRASES as readonly string[]).includes(value);
}

/** A phrase as the runtime sent it; undefined for none, or for one this build does not know. */
export function billingPhraseFromWire(value: unknown): BillingPhrase | undefined {
  return isBillingPhrase(value) ? value : undefined;
}

/** True for the two phrases that can add to a bill. Switching one of these on asks once. */
export function billingCanCost(phrase: BillingPhrase | undefined): boolean {
  return phrase === "pay_per_use" || phrase === "plan_can_cost_extra";
}

export function billingTitle(phrase: BillingPhrase): string {
  return `${BILLING_LABELS[phrase]}: ${BILLING_MEANINGS[phrase]}`;
}

/**
 * The label for how the model a turn is served on bills, when that use can add to a bill ("Pay per use"); undefined
 * when it cannot, or when the list does not carry the model. `ref` is `provider/model`; `models` is the `models.list`
 * rows the client holds. Read where a fallback is shown, so a turn that left a plan for a pay-per-use account says so
 * (T-01ba3cb8b672).
 */
export function servedBillingNote(
  ref: string,
  models: readonly { provider: string; id: string; billing?: unknown }[],
): string | undefined {
  const slash = ref.indexOf("/");
  if (slash <= 0) return undefined;
  const provider = ref.slice(0, slash);
  const id = ref.slice(slash + 1);
  return billingCostLabel(models.find((m) => m.provider === provider && m.id === id)?.billing);
}

/** The label for a wire billing phrase when that use can add to a bill ("Pay per use"); undefined otherwise. */
export function billingCostLabel(value: unknown): string | undefined {
  const phrase = billingPhraseFromWire(value);
  return phrase && billingCanCost(phrase) ? BILLING_LABELS[phrase] : undefined;
}

/**
 * The billing phrase of the chat's own accounts for the model `provider/modelId` (chat.activity `accountBilling`), or
 * undefined when the chat names none for it. A row with a `model` (a router's per-model billing) speaks for that model
 * only.
 */
export function servedAccountBilling(
  provider: string | null | undefined,
  modelId: string | null | undefined,
  rows: readonly { provider: string; model?: string; billing: string }[] | null | undefined,
): string | undefined {
  const target = provider?.trim().toLowerCase();
  if (!target || !rows) return undefined;
  return rows.find(
    (row) => row.provider.trim().toLowerCase() === target && (!row.model || row.model === modelId),
  )?.billing;
}
