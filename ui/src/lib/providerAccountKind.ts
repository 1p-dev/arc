import { SIGN_IN_CREDENTIAL_TYPES, type BillingEvidence } from "@/components/modelProviders";
import { accountKindOf, type AccountKind, type BillingFacts, type CredentialFacts } from "@/lib/accountKind";
import { splitTrailingThinkingLevel } from "@/lib/chainEntry";

/**
 * The account kind of an onboard.status row: what the labels beside a provider
 * or account name read. The gateway attaches the provider's catalogue facts to
 * every row of a provider it has a file for (`catalogueBilling`, and
 * `catalogueIncluded` for the platform's own provider, beside
 * `catalogueAccount`); the row's own credential (`type`, `accountPlan`,
 * `accountPlanDeclined`) decides a provider that bills both ways.
 *
 * Read off the SAME collapsed row the pickers rank their groups by
 * (`collapseProviderRows`, whose row is the most telling credential of the
 * provider), so a group's label and its place in the operator's order come
 * from one answer. `isSubscriptionServed(row)` is true exactly when this says
 * "subscription" (src/test/account-kind-labels.test.tsx holds the two together).
 */
export interface AccountKindEvidence extends BillingEvidence {
  /** Where the credential comes from: env and config rows state nothing about the account. */
  source?: string;
  /** The provider's catalogue `billing`, or what its account block implies; absent when the catalogue has no file for it. */
  catalogueBilling?: unknown;
  /** The provider is the platform's own (catalogue `included`). */
  catalogueIncluded?: boolean;
}

function readBilling(value: unknown): BillingFacts["billing"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { perToken, plan } = value as { perToken?: unknown; plan?: unknown };
  return typeof perToken === "boolean" && typeof plan === "boolean" ? { perToken, plan } : undefined;
}

function readAccount(value: unknown): BillingFacts["account"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { plan, accountPlan, planUnlessDeclined } = value as {
    plan?: unknown;
    accountPlan?: unknown;
    planUnlessDeclined?: unknown;
  };
  return {
    ...(typeof plan === "string" ? { plan } : {}),
    ...(accountPlan === true ? { accountPlan: true } : {}),
    ...(planUnlessDeclined === true ? { planUnlessDeclined: true } : {}),
  };
}

/** The catalogue facts on a row, or undefined when the gateway attached none (no catalogue file). */
export function rowBillingFacts(row: AccountKindEvidence | undefined): BillingFacts | undefined {
  if (!row) return undefined;
  const billing = readBilling(row.catalogueBilling);
  const account = readAccount(row.catalogueAccount);
  if (!billing && !account && row.catalogueIncluded !== true) return undefined;
  return {
    ...(billing ? { billing } : {}),
    ...(account ? { account } : {}),
    ...(row.catalogueIncluded === true ? { included: true } : {}),
  };
}

/** What the rule reads about the row's own credential. */
export function rowCredentialFacts(row: AccountKindEvidence): CredentialFacts {
  return {
    signIn: SIGN_IN_CREDENTIAL_TYPES.includes(row.type ?? ""),
    onPlan: row.accountPlan === true,
    declinedPlan: row.accountPlanDeclined === true,
  };
}

/** The kind of the account a row names, or undefined for a provider the catalogue has no file for. */
export function accountKindFor(row: AccountKindEvidence | undefined): AccountKind | undefined {
  return row ? accountKindOf(rowBillingFacts(row), rowCredentialFacts(row)) : undefined;
}

/**
 * The kind a group of providers shares (a picker family: Ollama is local
 * Ollama and Ollama Cloud), or undefined when they differ or one is unknown.
 * A group header shows it; where it is undefined, each row shows its own.
 */
export function sharedAccountKind(kinds: readonly (AccountKind | undefined)[]): AccountKind | undefined {
  const [first] = kinds;
  return first !== undefined && kinds.every((kind) => kind === first) ? first : undefined;
}

/**
 * The provider a routing chain entry names, for the label beside it:
 * `provider/model` with its level aside, or, for a bare id, the connected
 * model that carries it. Undefined when neither says.
 */
export function chainEntryProvider(
  raw: string,
  models: readonly { provider: string; id: string }[],
): string | undefined {
  const ref = splitTrailingThinkingLevel(raw).ref;
  const slash = ref.indexOf("/");
  return slash > 0 ? ref.slice(0, slash) : models.find((model) => model.id === ref)?.provider;
}
