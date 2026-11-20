/**
 * Whether Arc may ask an account's provider something nobody asked for (a
 * space's guide, an hourly relisting for descriptions). Only where it cannot
 * add to a bill: a provider that bills nothing, or an account the operator
 * set to be used automatically and confirmed on its last step. An account on
 * "only when you pick it", or one still waiting for that yes, is asked only by
 * the operator's own calls (section 03, "No surprise bills").
 */

import { phraseCanBill } from "../canon/billing-phrase.js";
import { readStoredMemoryAccount } from "../memory-providers/accounts/store.js";
import { addableProvider } from "../memory-providers/registry.js";

export function accountMayBeAskedUnbidden(accountId: string): boolean {
  const account = readStoredMemoryAccount(accountId);
  const provider = account ? addableProvider(account.provider) : null;
  if (!account || !provider) {
    return false;
  }
  return !phraseCanBill(provider.added.bills) || (account.place === "automatic" && account.confirmed);
}
