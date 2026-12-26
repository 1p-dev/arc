/**
 * Canon fact: what a `model-allow` card says when approving it also switches the model's account on for the kind, so
 * the operator reads it before they approve. `can_bill`: the account's other models may add to a bill, or nothing tells;
 * `cannot_bill`: none of what goes on can, or each model that can needs a yes of its own.
 */

const ACCOUNT_GOES_ON = ["can_bill", "cannot_bill"] as const;
export type AccountGoesOn = (typeof ACCOUNT_GOES_ON)[number];

export function isAccountGoesOn(value: unknown): value is AccountGoesOn {
  return (ACCOUNT_GOES_ON as readonly unknown[]).includes(value);
}

/** The sentences after the card's question, without the closing full stop, as the question has none. */
export function accountGoesOnWords(goesOn: AccountGoesOn | undefined, kindWords: string): string {
  if (!goesOn) {
    return "";
  }
  const bills = goesOn === "can_bill" ? ", including any that bill" : "";
  return `. This also switches the account on for ${kindWords}. Arc may then use the account's other models for ${kindWords} too${bills}`;
}
