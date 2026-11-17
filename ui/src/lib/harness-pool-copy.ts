/**
 * The words of a harness's own list of accounts, written once so the page's ask-once dialog and the chat's
 * `harness-pool` card (an agent asking to add an account that bills) say the same thing about the same yes.
 * Consumer words, with Arc as the product's name.
 */

/** The one line over the list: the order is the try order. */
export const POOL_ORDER_LINE = "Accounts are tried in this order, top first. A cooling one is tried last until it is back.";

/** Who bills, and what the yes lets Arc do: the dialog's first paragraph and the card's billing sentence. */
export function poolBillingSentence(biller: string, harness: string): string {
  return `${biller} bills for this. Once it is in ${harness}'s accounts, Arc may use it without asking, and each use is charged to you.`;
}

/** The dialog's last paragraph, and the card's: how to undo it, and what undoing leaves. */
export function poolBillingUndo(harness: string): string {
  return `Take it out of ${harness}'s accounts at any time. What is already charged stays charged.`;
}

/** The ask-once dialog's wording for an add. */
export function poolBillingDialogCopy(biller: string, harness: string) {
  return {
    title: `Let ${harness} use this account by itself?`,
    intro: poolBillingSentence(biller, harness),
    outro: poolBillingUndo(harness),
    cancelLabel: "Not now",
  };
}

/** The button that confirms it, and the one on the picker's rows that opens it. */
export const poolAddLabel = (harness: string): string => `Add to ${harness}`;
