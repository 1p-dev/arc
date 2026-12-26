/**
 * Canon fact: how a row bills, in one of five phrases (routing experience,
 * section 05, "The words"; Frank, 2026-11-14).
 *
 * A row is a model on its account for one kind, and the phrase is a fact of the
 * ROW, not of the account: the same subscription can serve one kind inside the
 * plan and another charged apart. The account's own kind (API, Subscription,
 * Included, `account-kind.ts`) stays on the account; the phrase is derived from
 * it and from what the runtime knows of the use.
 *
 * | Phrase | It means | Can add to a bill |
 * | In your plan | A subscription serves it inside the plan | No |
 * | Included | Player One provides it | No |
 * | Free | A keyless or local provider | No |
 * | Pay per use | An API key | Yes |
 * | Plan, can cost extra | A subscription serves it, and this use is charged apart from the plan, or the account is drawing on paid extra usage | Yes |
 *
 * In 4.0.29 "Plan, can cost extra" shows only where the runtime already knows an
 * account is drawing on paid extra usage (Claude's). The catalogue has no word
 * yet for a kind a plan charges apart, so `chargedApart` is false until it does.
 *
 * "Anything that can bill asks once": switching on, or allowing, a row whose
 * phrase can bill opens one dialog. {@link phraseCanBill} is the one answer to
 * "can this add to a bill".
 */

import type { AccountKind } from "./account-kind.js";
import type { OwnerBillingMode } from "./owner-billing.js";

export const BILLING_PHRASES = ["in_your_plan", "included", "free", "pay_per_use", "plan_can_cost_extra"] as const;
export type BillingPhrase = (typeof BILLING_PHRASES)[number];

/** The words the pages show. */
export const BILLING_PHRASE_LABELS: Readonly<Record<BillingPhrase, string>> = {
  in_your_plan: "In your plan",
  included: "Included",
  free: "Free",
  pay_per_use: "Pay per use",
  plan_can_cost_extra: "Plan, can cost extra",
};

export function isBillingPhrase(value: unknown): value is BillingPhrase {
  return typeof value === "string" && (BILLING_PHRASES as readonly string[]).includes(value);
}

/**
 * An account's own answer to "does usage past its plan bill", kept as `metadata.paidExtra` on its credential: "on" or
 * "off", read from the provider when the account is connected (GitHub Copilot's account read says whether paid usage
 * past the allowance is permitted: a budget the person set, or extra usage their admins allow; lane O, 22 Nov 2026).
 * "on" makes a plan account's uses "Plan, can cost extra", so they wait for the operator's OK like any use that bills.
 * Every read of the account before a dispatch refreshes it (`agents/providers/github-copilot-host.ts`).
 */
export const PAID_EXTRA_METADATA_KEY = "paidExtra";

/**
 * The providers whose plan accounts can bill past their allowance and say at connect whether they do. An account of
 * one with no answer stored (a sign-in made another way, an answer GitHub did not give) is read as one that can,
 * failing closed (security review of lane O, finding 2).
 */
export const PAID_EXTRA_PROVIDERS: readonly string[] = ["github-copilot"];

/** Whether this account's usage past its plan can bill: its stored answer, else whether its provider's plans can. */
export function credentialDrawsPaidExtra(
  credential: { provider?: string; metadata?: Readonly<Record<string, unknown>> } | undefined, // secret-scan-ok -- typed runtime value, not a literal secret
): boolean {
  const answer = credential?.metadata?.[PAID_EXTRA_METADATA_KEY];
  if (answer === "on" || answer === true) {
    return true;
  }
  if (answer === "off" || answer === false) {
    return false;
  }
  return PAID_EXTRA_PROVIDERS.includes((credential?.provider ?? "").trim().toLowerCase());
}

/**
 * Whether the account's provider has said if usage past its plan bills. For the words of a warning only: whether the
 * use waits for the operator's OK is {@link credentialDrawsPaidExtra}'s answer, which reads silence by the provider.
 */
export function paidExtraAnswered(
  credential: { metadata?: Readonly<Record<string, unknown>> } | undefined, // secret-scan-ok -- typed runtime value, not a literal secret
): boolean {
  const answer = credential?.metadata?.[PAID_EXTRA_METADATA_KEY];
  return answer === "on" || answer === "off" || typeof answer === "boolean";
}

/** Whether a row with this phrase can add to a bill. */
export function phraseCanBill(phrase: BillingPhrase): boolean {
  return phrase === "pay_per_use" || phrase === "plan_can_cost_extra";
}

/**
 * How one row bills. `accountKind` is the account's (`account-kind.ts`);
 * `keyless` is a provider that needs no account (a local endpoint, DuckDuckGo,
 * the Microsoft voice): free. An account whose kind the rule cannot tell (a
 * sign-in on a provider with no catalogue file) is read as pay per use: the
 * answer that can bill is the one never to be wrong the other way.
 */
export function billingPhraseOfRow(facts: {
  accountKind: AccountKind | undefined;
  keyless?: boolean;
  /** The kind is one this plan charges apart, or the account is drawing on paid extra usage. */
  chargedApart?: boolean;
  /** Explicit operator billing mode on a router or custom connection (`canon/owner-billing.ts`). */
  ownerBilling?: OwnerBillingMode;
}): BillingPhrase {
  // D-1204 precedence: for sign-ins (or any plan row drawing paid extra usage), `chargedApart`
  // ALWAYS wins over both `Flat rate` and `Free` so an operator override never hides
  // vendor-reported paid-extra billing. Applicable API accounts (`chargedApart` false/omitted)
  // keep their explicit `Free` override.
  if (facts.ownerBilling === "flat_rate") {
    return facts.chargedApart === true ? "plan_can_cost_extra" : "in_your_plan";
  }
  if (facts.ownerBilling === "free") {
    return facts.chargedApart === true ? "plan_can_cost_extra" : "free";
  }
  if (facts.ownerBilling === "pay_per_use") {
    return "pay_per_use";
  }
  if (facts.keyless === true) {
    return "free";
  }
  switch (facts.accountKind) {
    case "included":
      return "included";
    case "subscription":
      return facts.chargedApart === true ? "plan_can_cost_extra" : "in_your_plan";
    case "api":
    case undefined:
      return "pay_per_use";
  }
}
