import { accountDisplayName } from "@/lib/accountName";
import { disambiguateAccountNames } from "@/lib/accountNameDisambiguate";
import { providerDisplayName } from "@/lib/provider-display";

/** What the Accounts page needs of an account to name it, as `onboard.status` sends it. */
export interface AccountPageRow {
  provider: string;
  customName?: string;
  account?: { email?: string };
  providerDisplay?: { displayName?: string };
}

/**
 * The account as the Accounts page names it: the operator's name for the connection, else the account's email (shown
 * in full, this is the operator's own page), else the provider's name. One rule (`accountDisplayName`, pinned to the
 * runtime's), so a key with neither reads as its provider.
 */
export function accountPageName(row: AccountPageRow): string {
  return accountDisplayName({
    accountName: row.customName,
    email: row.account?.email,
    providerName: providerDisplayName(row.provider),
  });
}

/** Every account's name by id, for lines that name accounts: "D1 (Claude)" when two accounts share "D1". */
export function accountPageNames(rows: ReadonlyArray<AccountPageRow & { id: string }>): Record<string, string> {
  return disambiguateAccountNames(
    rows.map((row) => ({
      id: row.id,
      name: accountPageName(row),
      serviceLabel: row.providerDisplay?.displayName ?? providerDisplayName(row.provider),
    })),
  );
}
