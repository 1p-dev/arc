import {
  SIGN_IN_CREDENTIAL_TYPES,
  collapseProviderRows,
  providerRow,
  type BillingEvidence,
} from "@/components/modelProviders";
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
  /** A config row that holds no key (a keyless local endpoint): its `api_key` type names the connection, not a key. */
  keyless?: boolean;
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
    apiKey: row.type === "api_key" && row.keyless !== true,
  };
}

/**
 * The kind of the account a row names. For a provider the catalogue has no
 * file for (a custom provider the operator added), "api" when the row holds an
 * API key, and undefined for a sign-in, a token or a keyless endpoint.
 */
export function accountKindFor(row: AccountKindEvidence | undefined): AccountKind | undefined {
  if (!row) return undefined;
  if (row.accountKind === "api" || row.accountKind === "subscription" || row.accountKind === "included") {
    return row.accountKind;
  }
  return accountKindOf(rowBillingFacts(row), rowCredentialFacts(row));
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
 * A chain entry's ref split from the account it pins: `provider/model@profile`
 * is the model `provider/model` on the stored account `profile` (a full
 * profile id, such as `<provider>:work`). A copy of the runtime's
 * `splitTrailingAuthProfile` (agents/model-ref-profile.ts), including its one
 * exception: an `@` followed by eight digits is a dated model id, not an
 * account. src/test/routing-chain-account-kind.test.tsx holds it to the
 * runtime's cases.
 */
export function splitEntryProfile(ref: string): { model: string; profile?: string } {
  const trimmed = ref.trim();
  if (!trimmed) return { model: "" };
  const lastSlash = trimmed.lastIndexOf("/");
  let delimiter = trimmed.indexOf("@", lastSlash + 1);
  if (delimiter <= 0) return { model: trimmed };
  if (/^\d{8}(?:@|$)/.test(trimmed.slice(delimiter + 1))) {
    const next = trimmed.indexOf("@", delimiter + 9);
    if (next < 0) return { model: trimmed };
    delimiter = next;
  }
  const model = trimmed.slice(0, delimiter).trim();
  const profile = trimmed.slice(delimiter + 1).trim();
  return model && profile ? { model, profile } : { model: trimmed };
}

/**
 * The provider a routing chain entry names, for the label beside it:
 * `provider/model` with its level and pinned account aside, or, for a bare
 * id, the connected model that carries it. Undefined when neither says.
 */
export function chainEntryProvider(
  raw: string,
  models: readonly { provider: string; id: string; foldedIds?: string[] }[],
): string | undefined {
  const ref = splitEntryProfile(splitTrailingThinkingLevel(raw).ref).model;
  const slash = ref.indexOf("/");
  return slash > 0
    ? ref.slice(0, slash)
    : models.find((model) => model.id === ref || Boolean(model.foldedIds?.includes(ref)))?.provider;
}

/**
 * The kind of the account a chain entry runs on. An entry pinned to one
 * account (`provider/model@profile`) says THAT account's kind, from its own
 * onboard.status row: an entry pinned to an API key reads "API" even where a
 * sign-in of the same provider makes the provider a subscription. Otherwise,
 * or when no connected account of the provider has that id, the provider's
 * kind, read off its most telling row as the pickers read it.
 */
export function chainEntryAccountKind<T extends AccountKindEvidence & { provider: string; id?: string }>(
  raw: string,
  context: { models: readonly { provider: string; id: string }[]; rows: readonly T[] | null | undefined },
): AccountKind | undefined {
  const provider = chainEntryProvider(raw, context.models);
  if (!provider) return undefined;
  const { profile } = splitEntryProfile(splitTrailingThinkingLevel(raw).ref);
  const target = provider.trim().toLowerCase();
  const pinned = profile
    ? (context.rows ?? []).find((row) => row.id === profile && row.provider.trim().toLowerCase() === target)
    : undefined;
  return accountKindFor(pinned ?? providerRow(collapseProviderRows(context.rows), provider));
}
