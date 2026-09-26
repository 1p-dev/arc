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
// The same answer prices a turn at $0 (agents/account-plan-cost.ts), and the
// UI reads the same catalogue fields off each onboard.status row
// (ui/src/components/modelProviders.ts isSubscriptionServed). No list of
// provider ids lives here.
//
// The question is asked of the PROVIDER, so it must be answered from every
// credential the provider has, not from a representative one (#524, Zendesk
// 2381): an active Claude Max account read as non-subscription because the
// lookup only ever inspected `anthropic:default`, so a Max account connected
// as a second or named account was invisible while its own account row still
// showed the Max plan. Availability is a separate axis: a disabled or cooled
// account still proves the instance HAS the subscription.

import * as fs from "node:fs";
import { type AccountKind, impliedBilling, providerAccountKind } from "../../canon/account-kind.js";
import {
  authProfileDeclinedPlan,
  authProfileOnPlan,
  credentialPlanFacts,
  isSignInCredentialType,
} from "../../canon/account-plan.js";
import { curatedProviderAccount, curatedProviderBillingFacts } from "../../catalog/curated-models.js";
import { resolveAuthStorePathForDisplay } from "../auth-profiles/paths.js";

type StoredCredentialShape = { type?: unknown; provider?: unknown; metadata?: Record<string, unknown> };

function normalizeProviderKey(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Every credential stored for this provider. The credential's own `provider`
 * field decides which provider a row belongs to; the profile-id prefix is only
 * a fallback for legacy rows that carry no provider, because ids are
 * operator-nameable and a renamed row must still resolve. Env and config
 * credentials never appear here and so can neither establish nor deny a
 * subscription: they carry no credential type. Missing or unreadable auth state
 * is no credentials, and leaves the provider unclassified.
 */
function storedCredentialsOf(provider: string): StoredCredentialShape[] {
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
    return Object.entries(profiles).flatMap(([profileId, credential]) => {
      if (!credential || typeof credential !== "object") {
        return [];
      }
      const owner = normalizeProviderKey(credential.provider);
      return (owner ? owner === target : normalizeProviderKey(profileId.split(":")[0]) === target) ? [credential] : [];
    });
  } catch {
    return [];
  }
}

/** True when ANY credential stored for this provider answers `proves`. */
function hasStoredCredential(provider: string, proves: (stored: StoredCredentialShape) => boolean): boolean {
  return storedCredentialsOf(provider).some(proves);
}

const isStoredSignIn = (credential: StoredCredentialShape) =>
  isSignInCredentialType(normalizeProviderKey(credential.type));
const isMarkedOnPlan = (credential: StoredCredentialShape) => authProfileOnPlan(credential);
const isNotDeclined = (credential: StoredCredentialShape) => !authProfileDeclinedPlan(credential);

/** True when models of this provider are plan-billed on this instance. */
export function isSubscriptionServed(provider: string): boolean {
  const normalized = normalizeProviderKey(provider);
  const account = curatedProviderAccount(normalized);
  if (account?.plan === "always") {
    // On a plan unless declined: until every stored account of the provider
    // has declined it (an env key cannot decline).
    return (
      account.planUnlessDeclined !== true ||
      !hasStoredCredential(normalized, () => true) ||
      hasStoredCredential(normalized, isNotDeclined)
    );
  }
  if (account?.plan === "oauth" && hasStoredCredential(normalized, isStoredSignIn)) {
    return true;
  }
  return account?.accountPlan === true && hasStoredCredential(normalized, isMarkedOnPlan);
}

/**
 * The provider's account kind on this instance ("api", "subscription" or
 * "included", canon/account-kind.ts), from its catalogue file and every
 * credential stored for it: the word the models tool and the admin model lists
 * show beside the provider. "subscription" exactly when `isSubscriptionServed`
 * is true. Undefined when the catalogue has no file for the provider.
 */
export function accountKindServed(provider: string): AccountKind | undefined {
  const facts = curatedProviderBillingFacts(normalizeProviderKey(provider));
  if (!facts) {
    return undefined;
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
