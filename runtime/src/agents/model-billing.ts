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
import {
  type BillingPhrase,
  billingPhraseOfRow,
  credentialDrawsPaidExtra,
  phraseCanBill,
} from "../canon/billing-phrase.js";
import { isFixtureProvider } from "../canon/fixture-providers.js";
import {
  type OwnerBillingSetting,
  parseOwnerBillingSetting,
  resolveOwnerBilling,
} from "../canon/owner-billing.js";
import type { RoutingKind } from "../canon/routing-kinds.js";
import { curatedProviderBillingFacts } from "../catalog/curated-models.js";
import { kindsServedByAccount } from "../catalog/provider-offers.js";
import { accountKindForCredential } from "./account-plan-predicate.js";
import { accountOwnerBillingSetting } from "./auth-profiles/owner-billing-read.js";
import { resolveAuthStorePathForDisplay } from "./auth-profiles/paths.js";
import { isNonSecretApiKeyMarker } from "./model-auth-markers.js";

type StoredCredentialShape = { type?: unknown; provider?: unknown; key?: unknown; metadata?: Record<string, unknown> };
type ParsedDisplayAuthStore = {
  profiles?: Record<string, StoredCredentialShape>;
  ownerBilling?: Record<string, OwnerBillingSetting>;
};

function normalizeProviderKey(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function readDisplayAuthStore(): ParsedDisplayAuthStore {
  try {
    // turn-path: whole-read allowed because this is the auth-profile store, a
    // few kilobytes of credential metadata, never a transcript or a session
    // store; the fallback walk and the chat-pin check ask it once per candidate
    // provider (openai-api-order), which is the scale it was written for.
    const raw = JSON.parse(fs.readFileSync(resolveAuthStorePathForDisplay(), "utf-8")) as {
      profiles?: Record<string, StoredCredentialShape>;
      ownerBilling?: Record<string, unknown>;
    };
    const profiles = raw.profiles && typeof raw.profiles === "object" ? raw.profiles : undefined;
    let ownerBilling: Record<string, OwnerBillingSetting> | undefined;
    if (raw.ownerBilling && typeof raw.ownerBilling === "object" && !Array.isArray(raw.ownerBilling)) {
      const parsed: Record<string, OwnerBillingSetting> = {};
      for (const [profileId, value] of Object.entries(raw.ownerBilling)) {
        const setting = parseOwnerBillingSetting(value);
        if (setting) {
          parsed[profileId] = setting;
        }
      }
      if (Object.keys(parsed).length > 0) {
        ownerBilling = parsed;
      }
    }
    return { profiles, ownerBilling };
  } catch {
    return {};
  }
}

function storedProfilesFrom(
  store: ParsedDisplayAuthStore,
  provider: string,
): Array<[string, StoredCredentialShape]> {
  const target = normalizeProviderKey(provider);
  const profiles = store.profiles;
  if (!target || !profiles || typeof profiles !== "object") {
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
}

function storedProfilesOf(provider: string): Array<[string, StoredCredentialShape]> {
  return storedProfilesFrom(readDisplayAuthStore(), provider);
}

function aggregateAccountKinds(kinds: readonly (AccountKind | undefined)[]): AccountKind | undefined {
  let result: AccountKind | undefined;
  for (const kind of kinds) {
    result = kind;
    if (kind === "included" || kind === "subscription") {
      return kind;
    }
  }
  return result;
}

function isKeylessEntry(entry: StoredCredentialShape | undefined): boolean {
  return entry?.type === "api_key" && typeof entry.key === "string" && isNonSecretApiKeyMarker(entry.key);
}

/**
 * The provider's account kind on this instance ("api", "subscription" or
 * "included", canon/account-kind.ts), from its catalogue file, stored accounts,
 * and any operator-set router/custom billing (`canon/owner-billing.ts`).
 */
export function accountKindServed(provider: string, modelId?: string): AccountKind | undefined {
  const normalized = normalizeProviderKey(provider);
  const facts = curatedProviderBillingFacts(normalized);
  if (facts?.included === true) {
    return "included";
  }
  const store = readDisplayAuthStore();
  const stored = storedProfilesFrom(store, provider);
  if (stored.length === 0) {
    return providerAccountKind(facts, []);
  }
  if (facts) {
    const billing = facts.billing ?? impliedBilling(facts.account);
    const hasOwnerOverride = stored.some(([profileId]) => accountOwnerBillingSetting(store, profileId) !== undefined);
    if (!hasOwnerOverride && (!billing.perToken || !billing.plan)) {
      return providerAccountKind(facts, []);
    }
  }
  return aggregateAccountKinds(
    stored.map(([profileId, credential]) =>
      accountKindForCredential(provider, credential, accountOwnerBillingSetting(store, profileId), modelId),
    ),
  );
}

/**
 * The account kind a use of `kind` bills as: the kind of the stored accounts that SERVE that kind
 * (`kindsServedByAccount`, the answer the rule uses), never the provider's best account.
 */
export function accountKindServingKind(provider: string, kind: RoutingKind, modelId?: string): AccountKind | undefined {
  const store = readDisplayAuthStore();
  const stored = storedProfilesFrom(store, provider);
  if (stored.length === 0) {
    return accountKindServed(provider, modelId);
  }
  const facts = curatedProviderBillingFacts(normalizeProviderKey(provider));
  const serving = stored.filter(([, credential]) =>
    kindsServedByAccount({
      provider: typeof credential.provider === "string" && credential.provider ? credential.provider : provider,
      signIn: credential.type === "oauth" || credential.type === "token",
    }).includes(kind),
  );
  return serving.length > 0
    ? aggregateAccountKinds(
        serving.map(([profileId, credential]) =>
          accountKindForCredential(provider, credential, accountOwnerBillingSetting(store, profileId), modelId),
        ),
      )
    : accountKindOf(facts, credentialPlanFacts({ type: "api_key" } as StoredCredentialShape));
}

/**
 * The canonical billing phrase for `(provider, kind, modelId?)`: honors
 * explicit owner-set connection and per-model billing (`canon/owner-billing.ts`)
 * on router/custom connections, falling back to `billingPhraseOfRow` for all
 * curated and unset connections.
 */
export function billingPhraseServingKind(
  provider: string,
  kind: RoutingKind,
  modelId?: string,
  opts?: { keyless?: boolean },
): BillingPhrase {
  if (opts?.keyless === true || isFixtureProvider(provider)) {
    return "free";
  }
  const store = readDisplayAuthStore();
  const stored = storedProfilesFrom(store, provider);
  const serving = stored.filter(([, credential]) =>
    kindsServedByAccount({
      provider: typeof credential.provider === "string" && credential.provider ? credential.provider : provider,
      signIn: credential.type === "oauth" || credential.type === "token",
    }).includes(kind),
  );
  if (serving.length > 0) {
    const phrases = serving.map(([profileId, credential]) => {
      const setting = accountOwnerBillingSetting(store, profileId);
      const resolved = resolveOwnerBilling(setting, modelId);
      return billingPhraseOfRow({
        accountKind: accountKindForCredential(provider, credential, setting, modelId),
        keyless: isKeylessEntry(credential),
        chargedApart: credentialDrawsPaidExtra({
          provider: typeof credential.provider === "string" && credential.provider ? credential.provider : provider,
          ...(credential.metadata ? { metadata: credential.metadata } : {}),
        }),
        ...(resolved.mode !== "not_set" ? { ownerBilling: resolved.mode } : {}),
      });
    });
    // Match providerAccountKind precedence: non-billing (included / in_your_plan / free) leads when any serving account covers it.
    const nonBilling = phrases.find((p) => !phraseCanBill(p));
    return nonBilling ?? phrases[0] ?? "pay_per_use";
  }
  return billingPhraseOfRow({
    accountKind: accountKindServingKind(provider, kind, modelId),
    keyless: opts?.keyless === true,
    chargedApart: providerDrawsPaidExtra(provider, kind),
  });
}

/**
 * Explicit owner-set billing phrase for `(provider, kind, modelId?)`, or
 * undefined when no serving stored profile carries an explicit ownerBilling
 * choice (so keyless/curated/unset rows keep their existing derivation).
 */
export function ownerBillingPhraseOfProvider(
  provider: string,
  kind: RoutingKind,
  modelId?: string,
): BillingPhrase | undefined {
  const store = readDisplayAuthStore();
  const stored = storedProfilesFrom(store, provider);
  const serving = stored.filter(([, credential]) =>
    kindsServedByAccount({
      provider: typeof credential.provider === "string" && credential.provider ? credential.provider : provider,
      signIn: credential.type === "oauth" || credential.type === "token",
    }).includes(kind),
  );
  const explicitPhrases: BillingPhrase[] = [];
  for (const [profileId] of serving) {
    const setting = accountOwnerBillingSetting(store, profileId);
    if (!setting) {
      continue;
    }
    const resolved = resolveOwnerBilling(setting, modelId);
    if (resolved.mode !== "not_set") {
      explicitPhrases.push(billingPhraseOfRow({ accountKind: undefined, ownerBilling: resolved.mode }));
    }
  }
  if (explicitPhrases.length === 0) {
    return undefined;
  }
  return explicitPhrases.find((p) => !phraseCanBill(p)) ?? explicitPhrases[0];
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
 * (`provider/model@profile`, the profile id exactly as stored).
 */
export function accountKindOfProfile(provider: string, profileId: string, modelId?: string): AccountKind | undefined {
  const store = readDisplayAuthStore();
  const stored = storedProfilesFrom(store, provider).find(([id]) => id === profileId.trim());
  return stored
    ? accountKindForCredential(provider, stored[1], accountOwnerBillingSetting(store, stored[0]), modelId)
    : undefined;
}

/**
 * True when models of this provider are plan-billed on this instance: its
 * account kind is "subscription" (curated plan or operator-set Flat rate).
 */
export function isSubscriptionServed(provider: string, modelId?: string): boolean {
  return accountKindServed(provider, modelId) === "subscription";
}
