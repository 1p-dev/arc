import { authProfileDisplayName } from "../../canon/account-name.js";
import { findOwnerBillingModelEntry } from "../../canon/owner-billing.js";
import { describeProviderAccount } from "../../canon/provider-account-subject.js";
import { accountUseSubject } from "./account-use-refusal.js";
import { accountOwnerBillingSetting } from "./owner-billing-read.js";
import type { AuthProfileStore } from "./types.js";

/**
 * An account a yes covers: its id, a name for a reader that can't look the account up, and when the model's billing on it
 * was set, where someone set it. The page sends id and `setAt` back with the yes, which holds only while both still stand.
 */
export type CoveredAccount = { id: string; label: string; setAt?: string };

/**
 * The accounts a yes covers, for a question to name. The web app names each by its id, as the Accounts page does, email
 * included. The lists that carry this answer every reader, so `label` is the operator's own name for the account, else
 * its provider and plain kind, never its email.
 */
export function coveredAccounts(
  store: AuthProfileStore,
  profileIds: readonly string[],
  modelId?: string,
): CoveredAccount[] {
  return profileIds.map((id) => {
    const credential = store.profiles[id]; // secret-scan-ok -- names only
    const { account } = describeProviderAccount({
      profileId: id,
      provider: credential?.provider,
      accountName: authProfileDisplayName(credential),
    });
    const setAt = findOwnerBillingModelEntry(accountOwnerBillingSetting(store, id), modelId)?.at;
    return { id, label: account ?? accountUseSubject(store, id), ...(setAt ? { setAt } : {}) };
  });
}
