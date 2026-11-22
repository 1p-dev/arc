// Subscription billing detection for the models/routing tools.
//
// Whether a model is served under a SUBSCRIPTION plan (flat-rate: using it
// costs plan quota, not per-token dollars) is a property of the provider AND
// the connected credential, not of the model row. The catalogue says which, in
// the provider file's `account` block (curatedProviderAccount):
//   - `plan: "always"`: every account is on a plan (ChatGPT Codex, Kimi Code,
//     the coding and token plans, GitHub Copilot); with `planUnlessDeclined`
//     (Ollama Cloud), every account but one the operator unticked;
//   - `plan: "oauth"`: a sign-in is a plan (Claude Pro or Max, SuperGrok),
//     an API key is per token. A sign-in is an OAuth credential or a static
//     sign-in token (a Claude setup token);
//   - `accountPlan: true`: an account the operator marked on a plan when
//     connecting it is one;
//   - otherwise (openai, google, openrouter, moonshot, ...) per token.
// The rule itself is the account-kind canon (canon/account-kind.ts): a provider
// is plan-billed here exactly when its account kind is "subscription". This
// module gathers the facts that rule reads (the provider's catalogue file and
// every credential stored for it) and asks it. The same rule prices a turn at
// $0 (agents/account-plan-predicate.ts), answers from a store already in hand
// (agents/subscription-served.ts), and labels every model and account choice
// in the UI (ui/src/lib/accountKind.ts). No list of provider ids lives here.
//
// The question is asked of the PROVIDER, so it must be answered from every
// credential the provider has, not from a representative one (#524, Zendesk
// 2381): an active Claude Max account read as non-subscription because the
// lookup only ever inspected `anthropic:default`, so a Max account connected
// as a second or named account was invisible while its own account row still
// showed the Max plan. Availability is a separate axis: a disabled or cooled
// account still proves the instance HAS the subscription.

import * as fs from "node:fs";
import { type AccountKind, accountKindOf, impliedBilling, providerAccountKind } from "../canon/account-kind.js";
import { credentialPlanFacts } from "../canon/account-plan.js";
import { credentialDrawsPaidExtra } from "../canon/billing-phrase.js";
import type { RoutingKind } from "../canon/routing-kinds.js";
import { curatedProviderBillingFacts } from "../catalog/curated-models.js";
import { kindsServedByAccount } from "../catalog/provider-offers.js";
import { resolveAuthStorePathForDisplay } from "./auth-profiles/paths.js";

type StoredCredentialShape = { type?: unknown; provider?: unknown; metadata?: Record<string, unknown> };

function normalizeProviderKey(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Every credential stored for this provider, with its profile id. The
 * credential's own `provider` field decides which provider a row belongs to;
 * the profile-id prefix is only a fallback for legacy rows that carry no
 * provider, because ids are operator-nameable and a renamed row must still
 * resolve. Env and config credentials never appear here and so can neither
 * establish nor deny a subscription: they carry no credential type. Missing or
 * unreadable auth state is no credentials, and leaves the provider
 * unclassified.
 */
function storedProfilesOf(provider: string): Array<[string, StoredCredentialShape]> {
  const target = normalizeProviderKey(provider);
  if (!target) {
    return [];
  }
  try {
    // turn-path: whole-read allowed because this is the auth-profile store, a
    // few kilobytes of credential metadata, never a transcript or a session
    // store; the fallback walk and the chat-pin check ask it once per candidate
    // provider (openai-api-order), which is the scale it was written for.
    const parsed = JSON.parse(fs.readFileSync(resolveAuthStorePathForDisplay(), "utf-8")) as {
      profiles?: Record<string, StoredCredentialShape>;
    };
    const profiles = parsed.profiles;
    if (!profiles || typeof profiles !== "object") {
      return [];
    }
    return Object.entries(profiles).flatMap(([profileId, credential]): Array<[string, StoredCredentialShape]> => {
      if (!credential || typeof credential !== "object") {
        return [];
      }
      const owner = normalizeProviderKey(credential.provider);
      return (owner ? owner === target : normalizeProviderKey(profileId.split(":")[0]) === target)
        ? [[profileId, credential]]
        : [];
    });
  } catch {
    return [];
  }
}

function storedCredentialsOf(provider: string): StoredCredentialShape[] {
  return storedProfilesOf(provider).map(([, credential]) => credential);
}

/**
 * The provider's account kind on this instance ("api", "subscription" or
 * "included", canon/account-kind.ts), from its catalogue file and every
 * credential stored for it: the word the models tool and the admin model lists
 * show beside the provider. With no catalogue file for the provider, only its
 * stored accounts can answer: "api" when they are all API keys, else
 * undefined (canon/account-kind.ts).
 */
export function accountKindServed(provider: string): AccountKind | undefined {
  const facts = curatedProviderBillingFacts(normalizeProviderKey(provider));
  if (!facts) {
    return providerAccountKind(
      undefined,
      storedCredentialsOf(provider).map((credential) => credentialPlanFacts(credential)),
    );
  }
  // The store is read only when the answer depends on the account: a provider
  // billed one way only, or included, answers the same for every account.
  const billing = facts.billing ?? impliedBilling(facts.account);
  if (facts.included === true || !billing.perToken || !billing.plan) {
    return providerAccountKind(facts, []);
  }
  return providerAccountKind(
    facts,
    storedCredentialsOf(provider).map((credential) => credentialPlanFacts(credential)),
  );
}

/**
 * The account kind a use of `kind` bills as: the kind of the stored accounts that SERVE that kind
 * (`kindsServedByAccount`, the answer the rule uses), never the provider's best account. xAI's SuperGrok sign-in serves
 * chat, describing images and reading PDFs and makes no image and no transcription, so those run on the xAI key and
 * bill per use, though `accountKindServed("xai")` says "subscription". With no stored account for the provider it is
 * the provider's own answer; with stored accounts and none serving the kind, the use runs on an API key.
 */
export function accountKindServingKind(provider: string, kind: RoutingKind): AccountKind | undefined {
  const stored = storedProfilesOf(provider).map(([, credential]) => credential);
  if (stored.length === 0) {
    return accountKindServed(provider);
  }
  const facts = curatedProviderBillingFacts(normalizeProviderKey(provider));
  const serving = stored.filter((credential) =>
    kindsServedByAccount({
      provider: typeof credential.provider === "string" && credential.provider ? credential.provider : provider,
      signIn: credential.type === "oauth" || credential.type === "token",
    }).includes(kind),
  );
  return serving.length > 0
    ? providerAccountKind(
        facts,
        serving.map((credential) => credentialPlanFacts(credential)),
      )
    : accountKindOf(facts, credentialPlanFacts({ type: "api_key" } as StoredCredentialShape));
}

/**
 * Whether an account of this provider serving the kind can bill past its plan (`canon/billing-phrase.ts`
 * `credentialDrawsPaidExtra`): what makes a plan's row "Plan, can cost extra" in the model lists, as it does on the
 * account (security review of lane O, finding 6).
 */
export function providerDrawsPaidExtra(provider: string, kind: RoutingKind): boolean {
  return storedProfilesOf(provider).some(
    ([, credential]) =>
      kindsServedByAccount({
        provider: typeof credential.provider === "string" && credential.provider ? credential.provider : provider,
        signIn: credential.type === "oauth" || credential.type === "token",
      }).includes(kind) &&
      credentialDrawsPaidExtra({
        provider: typeof credential.provider === "string" && credential.provider ? credential.provider : provider,
        ...(credential.metadata ? { metadata: credential.metadata } : {}),
      }),
  );
}

/**
 * The kind of ONE stored account of this provider, the one a chain entry pins
 * (`provider/model@profile`, the profile id exactly as stored). An entry pinned
 * to an API key is "api" even where a sign-in of the same provider makes the
 * provider a subscription. Undefined when the store holds no account of the
 * provider with that id, or when the rule has no answer for it (a sign-in on a
 * provider the catalogue has no file for).
 */
export function accountKindOfProfile(provider: string, profileId: string): AccountKind | undefined {
  const facts = curatedProviderBillingFacts(normalizeProviderKey(provider));
  const stored = storedProfilesOf(provider).find(([id]) => id === profileId.trim());
  return stored ? accountKindOf(facts, credentialPlanFacts(stored[1])) : undefined;
}

/**
 * True when models of this provider are plan-billed on this instance: its
 * account kind is "subscription". Every account is on the plan (`plan:
 * "always"`, with `planUnlessDeclined` until every stored account declined
 * it); or any stored sign-in, where a sign-in is the plan (`plan: "oauth"`); or
 * any stored account the operator marked on (`accountPlan`).
 */
export function isSubscriptionServed(provider: string): boolean {
  // Without a catalogue file the rule's only answer is "api" (canon/account-kind.ts),
  // so the fallback walk asks no store for a custom provider.
  if (!curatedProviderBillingFacts(normalizeProviderKey(provider))) {
    return false;
  }
  return accountKindServed(provider) === "subscription";
}
