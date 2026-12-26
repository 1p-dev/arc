import type { ProviderAccountsMap } from "@/gateway/providerAccounts";
import { accountPageNames } from "@/lib/accountPageName";
import { providerAuthId } from "@/lib/providerAuthId";

/**
 * An account a yes covers: its id, the runtime's name for it, which never holds the account's email, and when the
 * model's billing on it was set, where someone set it.
 */
export interface CoveredAccount {
  id: string;
  label: string;
  setAt?: string;
}

/**
 * The accounts that writing this switch gives a model's own yes on: a model that bills there, though the row's own
 * billing may be another account's. The page asks about them as Pay per use and sends them with the write. Taking a
 * block away or switching off gives no yes.
 */
export function accountsToAsk(
  modelSwitch: string | null,
  row: { allowAccounts?: readonly CoveredAccount[] },
): readonly CoveredAccount[] | undefined {
  return modelSwitch === "always" && row.allowAccounts?.length ? row.allowAccounts : undefined;
}

/** Those accounts as `routing.model.setSwitch` takes them; nothing where there is none to ask about. */
export function askedAccountsParam(accounts: readonly CoveredAccount[] | undefined) {
  return accounts?.length ? { accounts: accounts.map(({ id, setAt }) => ({ id, ...(setAt ? { setAt } : {}) })) } : {};
}

type AccountsRead = Pick<ProviderAccountsMap, "profiles" | "byProfile"> | null;

const fold = (value: string) => value.trim().toLowerCase();
const endOf = (id: string) => id.slice(id.lastIndexOf(":") + 1);

/**
 * What the question calls the accounts a yes covers: each as the Accounts page names it, so the person knows which one
 * they agree to. Where any other account reads the same, covered or not, the end of the id tells them apart, or the
 * whole id where that is the same as well. An account that can't be read can't be compared: it has the runtime's name
 * and its whole id.
 */
export function coveredAccountNames(covered: readonly CoveredAccount[], accounts: AccountsRead): string[] {
  const names = accountPageNames(
    Object.values(accounts?.profiles ?? {}).map((row) => ({
      ...row,
      account: { email: accounts?.byProfile[row.id]?.email ?? row.signInEmail },
    })),
  );
  return covered.map(({ id, label }) => {
    const name = names[id];
    if (name === undefined) return `${label} · ${id}`;
    const alike = Object.keys(names).filter((other) => other !== id && fold(names[other]) === fold(name));
    if (alike.length === 0) return name;
    return `${name} · ${alike.some((other) => fold(endOf(other)) === fold(endOf(id))) ? id : endOf(id)}`;
  });
}

/** Whether the one account a yes covers is the provider's only one, which the question already names by its provider. */
export function isProvidersOnlyAccount(covered: readonly CoveredAccount[], accounts: AccountsRead): boolean {
  const own = covered.length === 1 ? accounts?.profiles?.[covered[0].id] : undefined;
  if (!own) return false;
  const provider = providerAuthId(own.provider);
  return Object.values(accounts?.profiles ?? {}).every((row) => row.id === own.id || providerAuthId(row.provider) !== provider);
}
