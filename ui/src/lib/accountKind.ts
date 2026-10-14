/**
 * The account-kind rule, UI copy. The runtime owner is
 * runtime/src/canon/account-kind.ts; the UI cannot import it, so this copy is
 * pinned to it by runtime/src/canon/account-kind.ui-parity.test.ts (which
 * loads this file directly, so it must import nothing).
 *
 * The kind is what every surface shows beside a provider or account name:
 * "API" (an API key, billed per token by the provider), "Subscription" (a
 * plan or sign-in, not a pay-per-token key) or "Included" (provided with
 * Player One). It comes from the provider's catalogue file (`included`, `billing`,
 * and, for a provider that bills both ways, the `account` block's rule applied
 * to the account's own credential). A provider with no catalogue file has a
 * kind only from the credential: an API key is "API"; a sign-in, a token or
 * an account that states nothing has none, and no label shows.
 */

export type AccountKind = "api" | "subscription" | "included";

export const ACCOUNT_KINDS: readonly AccountKind[] = ["api", "subscription", "included"];

export const ACCOUNT_KIND_LABELS: Readonly<Record<AccountKind, string>> = {
  api: "API",
  subscription: "Subscription",
  included: "Included",
};

export const ACCOUNT_KIND_MEANINGS: Readonly<Record<AccountKind, string>> = {
  api: "an API key, billed per token by the provider",
  subscription: "a plan or sign-in, not a pay-per-token key",
  included: "provided with Player One, at no cost to you",
};

export function accountKindTitle(kind: AccountKind): string {
  return `${ACCOUNT_KIND_LABELS[kind]}: ${ACCOUNT_KIND_MEANINGS[kind]}.`;
}

export type BillingFacts = {
  billing?: { perToken: boolean; plan: boolean };
  account?: { plan?: string; accountPlan?: boolean; planUnlessDeclined?: boolean };
  included?: boolean;
};

export type CredentialFacts = {
  signIn: boolean;
  onPlan: boolean;
  declinedPlan: boolean;
  apiKey: boolean;
};

export function impliedBilling(account: BillingFacts["account"]): { perToken: boolean; plan: boolean } {
  if (account?.plan === "always") {
    return { perToken: account.planUnlessDeclined === true, plan: true }; // secret-scan-ok -- typed runtime value, not a literal secret
  }
  if (account?.plan === "oauth" || account?.accountPlan === true) {
    return { perToken: true, plan: true };
  }
  return { perToken: true, plan: false };
}

function accountOnPlan(account: BillingFacts["account"], held: CredentialFacts | undefined): boolean {
  if (account?.plan === "always") {
    return !(account.planUnlessDeclined === true && held?.declinedPlan === true);
  }
  if (account?.plan === "oauth" && held?.signIn === true) {
    return true;
  }
  return account?.accountPlan === true && held?.onPlan === true;
}

export function accountKindOf(
  facts: BillingFacts | undefined,
  credential: CredentialFacts | undefined, // secret-scan-ok -- typed runtime value, not a literal secret
): AccountKind | undefined {
  if (!facts) {
    return credential?.apiKey === true ? "api" : undefined;
  }
  if (facts.included === true) {
    return "included";
  }
  const billing = facts.billing ?? impliedBilling(facts.account);
  if (!billing.plan) {
    return "api";
  }
  if (!billing.perToken) {
    return "subscription";
  }
  return accountOnPlan(facts.account, credential) ? "subscription" : "api";
}

export function providerAccountKind(
  facts: BillingFacts | undefined,
  credentials: readonly CredentialFacts[],
): AccountKind | undefined {
  if (credentials.length === 0) {
    return accountKindOf(facts, undefined);
  }
  let kind: AccountKind | undefined;
  for (const credential of credentials) {
    kind = accountKindOf(facts, credential);
    if (kind !== "api") {
      return kind;
    }
  }
  return kind;
}
