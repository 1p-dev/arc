import { listSentence } from "@/components/settings/used-for/usedForWords";
import { useProviderAccounts } from "@/gateway/jobsApi";
import { coveredAccountNames, isProvidersOnlyAccount, type CoveredAccount } from "@/lib/coveredAccounts";

/** The question's line that names the accounts a yes covers. The provider's only account needs none. */
export function CoveredAccounts({ accounts }: { accounts: readonly CoveredAccount[] }) {
  const { data } = useProviderAccounts();
  if (accounts.length === 0 || isProvidersOnlyAccount(accounts, data)) return null;
  return (
    <p className="break-words text-foreground" data-billing-accounts>
      This covers {accounts.length === 1 ? "one account" : `${accounts.length} accounts`}:{" "}
      {listSentence(coveredAccountNames(accounts, data))}.
    </p>
  );
}
