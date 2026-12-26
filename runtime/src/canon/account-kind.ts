/**
 * Canon fact: what KIND of account serves a provider's models, in the words
 * every surface shows beside the provider or account name.
 *
 *   - "api": an API key, billed per token by the provider;
 *   - "subscription": a plan or sign-in, not a pay-per-token key (ChatGPT,
 *     Claude Pro or Max, SuperGrok, the coding and token plans);
 *   - "included": provided with Player One (Player One Voice, the voice-only
 *     provider). The platform pays on an installation it hosts; where the owner
 *     set their own `GROQ_API_KEY`, that key pays for the transcription.
 *
 * On mai (2026-09-25) the chat's model picker listed the OpenAI API group
 * above the ChatGPT subscription, with the same logo, and the operator pinned
 * a model on the API key by accident; the key's credit was gone in a day.
 * `provider-preference.ts` fixed the order. This fixes what each group, row
 * and account SAYS it is, so an API key can always be told from a
 * subscription where a model or an account is chosen or shown.
 *
 * The answer comes from the provider's catalogue file:
 *
 *   1. `included: true` is "included".
 *   2. Its `billing` (per token, by plan, or both). A file with no `billing`
 *      bills as its `account` block implies (`impliedBilling`, the rule the
 *      publish gate holds `billing` to), so a voice-only provider with neither
 *      is per token.
 *   3. Per token only is "api"; plan only is "subscription".
 *   4. Both: the account decides, by the rule the `account` block names. With
 *      `plan: "always"` and `planUnlessDeclined`, every account but one the
 *      operator unticked; with `plan: "oauth"`, a sign-in (an OAuth credential
 *      or a static sign-in token); with `accountPlan`, an account the operator
 *      marked on a plan. Any other account is "api".
 *
 * A provider the catalogue has no file for (a self-hosted endpoint, a custom
 * OpenAI-compatible provider) has no billing facts, so only the credential can
 * answer: an API key is "api", whatever the provider (an operator who added a
 * provider with a key pays for it per use). A sign-in or a token says nothing
 * about a plan without a file, and neither does an account that states
 * nothing (an env key, a keyless local endpoint), so those have no answer and
 * no label shows.
 *
 * The provider's own kind (`providerAccountKind`) is "subscription" when ANY
 * of its stored accounts is (#524: a Claude Max sign-in connected as a named
 * account still proves the plan), or, with none stored (an env key), when an
 * account that states nothing is. That is `isSubscriptionServed`'s answer
 * (agents/model-billing.ts), and the model pickers rank their groups by
 * it (`provider-preference.ts`), so a label and the order can never disagree.
 *
 * The UI keeps a copy in ui/src/lib/accountKind.ts, pinned to this file by
 * `account-kind.ui-parity.test.ts`. This module imports nothing, so the copy
 * can mirror it line for line; only the agent tools' words at the end are the
 * runtime's alone.
 */

export type AccountKind = "api" | "subscription" | "included";

export const ACCOUNT_KINDS: readonly AccountKind[] = ["api", "subscription", "included"];

/** The word every surface shows for a kind, the models tool included. */
export const ACCOUNT_KIND_LABELS: Readonly<Record<AccountKind, string>> = {
  api: "API",
  subscription: "Subscription",
  included: "Included",
};

/** What each kind means, in the words of the label's tooltip and the models tool's legend. */
export const ACCOUNT_KIND_MEANINGS: Readonly<Record<AccountKind, string>> = {
  api: "an API key, billed per token by the provider",
  subscription: "a plan or sign-in, not a pay-per-token key",
  included: "provided with Player One",
};

/** The label's tooltip: "API: an API key, billed per token by the provider." */
export function accountKindTitle(kind: AccountKind): string {
  return `${ACCOUNT_KIND_LABELS[kind]}: ${ACCOUNT_KIND_MEANINGS[kind]}.`;
}

/** What a provider's catalogue file says about how it bills. */
export type BillingFacts = {
  /** The file's `billing`: per token, by plan, or both. */
  billing?: { perToken: boolean; plan: boolean };
  /** The file's `account` block: which accounts are on the plan when it bills both ways. */
  account?: { plan?: string; accountPlan?: boolean; planUnlessDeclined?: boolean };
  /** The file's `included`: the platform provides it. */
  included?: boolean;
};

/** What the answer reads about one stored account. */
export type CredentialFacts = {
  /** A sign-in: an OAuth credential, or a static sign-in token such as a Claude setup token. */
  signIn: boolean;
  /** The operator marked this account on a plan when connecting it. */
  onPlan: boolean;
  /** The operator unticked "this account is on a plan" for this account. */
  declinedPlan: boolean;
  /** The credential is an API key (`type: "api_key"`, holding a key): with no catalogue file, the one thing that tells the kind. */
  apiKey: boolean;
};

/**
 * The billing an `account` block implies, in `billing`'s words: `plan:
 * "always"` is plan only (both, with `planUnlessDeclined`); `plan: "oauth"` or
 * the `accountPlan` switch is both; neither is per token only. The catalogue's
 * `billingImpliedByAccount` (catalog/catalogue-format.ts) states the same rule
 * for the publish gate; `account-kind.test.ts` holds the two together.
 */
export function impliedBilling(account: BillingFacts["account"]): { perToken: boolean; plan: boolean } {
  if (account?.plan === "always") {
    return { perToken: account.planUnlessDeclined === true, plan: true }; // secret-scan-ok -- typed runtime value, not a literal secret
  }
  if (account?.plan === "oauth" || account?.accountPlan === true) {
    return { perToken: true, plan: true };
  }
  return { perToken: true, plan: false };
}

/** True when this account serves on the provider's plan, by the rule its `account` block names. */
function accountOnPlan(account: BillingFacts["account"], held: CredentialFacts | undefined): boolean {
  if (account?.plan === "always") {
    return !(account.planUnlessDeclined === true && held?.declinedPlan === true);
  }
  if (account?.plan === "oauth" && held?.signIn === true) {
    return true;
  }
  return account?.accountPlan === true && held?.onPlan === true;
}

/**
 * The kind of ONE account of a provider: the account a card, a pick or a
 * turn names. `credential` undefined is an account that states nothing (an
 * env key). With no catalogue file for the provider, "api" for an API key and
 * undefined for anything else.
 */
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

/**
 * The kind of a PROVIDER, from every account stored for it: "subscription"
 * when any of them serves on the plan, or, with none stored (an env key),
 * when an account that states nothing does. Availability does not enter: a
 * switched-off or cooling account still proves the plan (#524).
 */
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

// ── The agent tools' words (runtime only: the UI draws the label instead) ───

/**
 * An agent tool's field for an account kind, in the words every surface
 * shows: `{ account: "API" }`, "Subscription" or "Included"; nothing where the
 * rule has no answer.
 */
export function accountField(kind: AccountKind | undefined): { account?: string } {
  return kind ? { account: ACCOUNT_KIND_LABELS[kind] } : {};
}

/** The models tool's legend line for `account`. */
export const ACCOUNT_LEGEND = `account = the kind of account behind the provider: ${ACCOUNT_KINDS.map(
  (kind) => `${ACCOUNT_KIND_LABELS[kind]} (${ACCOUNT_KIND_MEANINGS[kind]})`,
).join(", ")}.`;
