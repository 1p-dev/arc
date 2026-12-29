import { billingCanCost, type BillingPhrase } from "./billingPhrase";

/**
 * The words of a harness's own list of accounts, kept together so the page's ask-once dialog and the chat's
 * `harness-pool` card (an agent asking to add an account) say the same about what stops an account. Consumer words,
 * with Arc as the product's name.
 */

/** The one line over the list: the order is the try order. */
export const POOL_ORDER_LINE = "Accounts are tried in this order, top first. A cooling one is tried last until it is back.";

/** Who bills, and what the yes lets Arc do: the dialog's first paragraph, for the harness's own list. */
export function poolBillingSentence(biller: string, harness: string): string {
  return `${biller} bills for this. Once it is in ${harness}'s accounts, Arc may use it without asking, and each use is charged to you.`;
}

/**
 * What an account is, as the runtime says it on the card (`accountForm`, `runtime/src/canon/
 * permission-requests-harness-pool.ts`): a router's own connection has no Use in Arc switch (each account behind it has
 * one), nor has a sign-in held on a computer. The page never guesses it from an id: a card without it says less.
 */
export const HARNESS_POOL_ACCOUNT_FORMS = ["account", "router-connection", "computer-sign-in"] as const;
export type HarnessPoolAccountForm = (typeof HARNESS_POOL_ACCOUNT_FORMS)[number];

const POOL_CAN_STILL_USE_IT = "A chat paid by an account pool can still use it while it is in that pool.";

/**
 * How to take an account out of the harness's own list, and what that doesn't stop: a chat that an account pool pays
 * for. Neither the dialog nor the card knows which pool a chat has, so this names what stops the account everywhere.
 */
function poolTakeOut(params: {
  harness: string;
  form: HarnessPoolAccountForm | undefined;
  canBill: boolean;
  runsOnSignIn?: boolean;
}): string {
  const { harness, form, canBill, runsOnSignIn } = params;
  const takeOut = `You can ask an agent to take it out of ${harness}'s accounts at any time.`;
  switch (form) {
    case "computer-sign-in":
      return runsOnSignIn
        ? `${takeOut} After that, no chat starts or resumes on it. A chat already open on it can go on until it closes.`
        : takeOut;
    case "router-connection":
      return `${takeOut} A chat paid by an account pool can still use the accounts this router brings in while they are in that pool. To stop them everywhere in Arc, turn off Use in Arc for each one in Accounts & Pools.`;
    case "account":
      return `${takeOut} ${POOL_CAN_STILL_USE_IT} To stop it everywhere in Arc, turn off Use in Arc for it in Accounts & Pools.`;
    default:
      // Raised before the runtime said what the account is: no switch is named, since it may have none. A sign-in on a
      // computer never bills, so the pool's sentence is true of any account that does.
      return canBill ? `${takeOut} ${POOL_CAN_STILL_USE_IT}` : takeOut;
  }
}

/** Who bills, on the card. Its question already says when the account is used, which isn't always "without asking". */
function cardBillingSentence(biller: string, phrase: BillingPhrase): string {
  return phrase === "plan_can_cost_extra"
    ? `${biller} can charge extra beyond your plan.`
    : `${biller} bills for this, and each use is charged to you.`;
}

const CHARGED_STAYS = "What is already charged stays charged.";

/**
 * The card's whole last paragraph. A card is also raised for an account that can't bill, when it isn't in the harness's
 * own pool. The billing label beside its name says how it bills; nothing here promises that it never will, since one
 * model of it can be set to bill per use.
 */
export function poolAccountTerms(params: {
  biller: string;
  harness: string;
  form: HarnessPoolAccountForm | undefined;
  phrase: BillingPhrase;
  /** For a sign-in held on a computer: whether this harness is the one that runs on it. */
  runsOnSignIn?: boolean;
}): string {
  const canBill = billingCanCost(params.phrase);
  const takeOut = poolTakeOut({
    harness: params.harness,
    form: params.form,
    canBill,
    runsOnSignIn: params.runsOnSignIn,
  });
  return canBill
    ? `${cardBillingSentence(params.biller, params.phrase)} ${takeOut} ${CHARGED_STAYS}`
    : takeOut;
}

/** The ask-once dialog's wording for an add. */
export function poolBillingDialogCopy(biller: string, harness: string) {
  return {
    title: `Let ${harness} use this account by itself?`,
    intro: poolBillingSentence(biller, harness),
    outro: `${poolTakeOut({ harness, form: "account", canBill: true })} ${CHARGED_STAYS}`,
    cancelLabel: "Not now",
  };
}

/** The button that confirms it, and the one on the picker's rows that opens it. */
export const poolAddLabel = (harness: string): string => `Add to ${harness}`;
