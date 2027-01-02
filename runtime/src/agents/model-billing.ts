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

import fs from "node:fs";
import { type AccountKind, accountKindOf, impliedBilling, providerAccountKind } from "../canon/account-kind.js";
import { credentialPlanFacts } from "../canon/account-plan.js";
import { type AccountUseSetting, parseAccountUseSetting } from "../canon/account-use.js";
import { isOperatorDisableActive, type OperatorDisable } from "../canon/availability.js";
import {
  type BillingPhrase,
  billingPhraseOfRow,
  credentialDrawsPaidExtra,
  phraseCanBill,
} from "../canon/billing-phrase.js";
import { isFixtureProvider } from "../canon/fixture-providers.js";
import { type OwnerBillingSetting, parseOwnerBillingSetting, resolveOwnerBilling } from "../canon/owner-billing.js";
import type { RoutingKind } from "../canon/routing-kinds.js";
import { curatedProviderBillingFacts } from "../catalog/curated-models.js";
import { kindsServedByAccount } from "../catalog/provider-offers.js";
import { fileChangeStamp } from "../infra/file-change-stamp.js";
import { accountKindForCredential } from "./account-plan-predicate.js";
import { accountUsableInArc, type AccountUseStore } from "./auth-profiles/account-use-refusal.js";
import { accountOwnerBillingSetting, supportsOwnerBillingProvider } from "./auth-profiles/owner-billing-read.js";
import { resolveAuthStorePathForDisplay } from "./auth-profiles/paths.js";
import type { AuthProfileCredential } from "./auth-profiles/types.js";
import { virtualAccountServesModel } from "./auth-profiles/virtual-account-fields.js";
import { isLocalStandInApiKey } from "./model-auth-markers.js";
import { runsOnOllamaCloud } from "./ollama-defaults.js";
import { normalizeProviderIdForAuth } from "./provider-id.js";

type StoredCredentialShape = {
  type?: unknown;
  provider?: unknown;
  key?: unknown;
  metadata?: Record<string, unknown>;
  via?: unknown;
  servedKinds?: unknown;
  servedModels?: unknown;
};
type ParsedDisplayAuthStore = {
  profiles?: Record<string, StoredCredentialShape>;
  ownerBilling?: Record<string, OwnerBillingSetting>;
  arcUse?: Record<string, AccountUseSetting>;
  operatorDisabled?: Record<string, OperatorDisable>;
};

function normalizeProviderKey(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * The last parse, kept while the file is unchanged: `models.list` asks once per catalogue row and the fallback walk
 * once per candidate provider (whole-scan audit, row 14). A file that changed in the last second is read every time
 * (fileChangeStamp). Callers only read what this returns.
 */
let displayStoreCache: { path: string; stamp: string; store: ParsedDisplayAuthStore } | undefined;

function readDisplayAuthStore(): ParsedDisplayAuthStore {
  const filePath = resolveAuthStorePathForDisplay();
  const stamp = fileChangeStamp(filePath);
  if (stamp && displayStoreCache?.path === filePath && displayStoreCache.stamp === stamp) {
    return displayStoreCache.store;
  }
  const store = parseDisplayAuthStore(filePath);
  displayStoreCache = stamp ? { path: filePath, stamp, store } : undefined;
  return store;
}

function parseDisplayAuthStore(filePath: string): ParsedDisplayAuthStore {
  try {
    // turn-path: whole-read allowed because this is the auth-profile store, a
    // few kilobytes of credential metadata, never a transcript or a session
    // store; read again only when the file changed (readDisplayAuthStore).
    const raw = JSON.parse(fs.readFileSync(filePath, "utf-8")) as {
      profiles?: Record<string, StoredCredentialShape>;
      ownerBilling?: Record<string, unknown>;
      arcUse?: Record<string, unknown>;
      operatorDisabled?: Record<string, unknown>;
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
    let arcUse: Record<string, AccountUseSetting> | undefined;
    if (raw.arcUse && typeof raw.arcUse === "object" && !Array.isArray(raw.arcUse)) {
      const parsed: Record<string, AccountUseSetting> = {};
      for (const [profileId, value] of Object.entries(raw.arcUse)) {
        const setting = parseAccountUseSetting(value);
        if (setting) {
          parsed[profileId] = setting;
        }
      }
      if (Object.keys(parsed).length > 0) {
        arcUse = parsed;
      }
    }
    let operatorDisabled: Record<string, OperatorDisable> | undefined;
    if (raw.operatorDisabled && typeof raw.operatorDisabled === "object" && !Array.isArray(raw.operatorDisabled)) {
      const parsed: Record<string, OperatorDisable> = {};
      for (const [id, v] of Object.entries(raw.operatorDisabled)) {
        const e = v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
        if (e && typeof e.setAt === "number" && Number.isFinite(e.setAt)) {
          parsed[id] = {
            setAt: e.setAt,
            ...(typeof e.until === "number" && Number.isFinite(e.until) ? { until: e.until } : {}),
          };
        }
      }
      if (Object.keys(parsed).length > 0) {
        operatorDisabled = parsed;
      }
    }
    return { profiles, ownerBilling, arcUse, operatorDisabled };
  } catch {
    return {};
  }
}

function storedProfilesFrom(
  store: ParsedDisplayAuthStore,
  provider: string,
  normalize: (value: string) => string = normalizeProviderKey,
): Array<[string, StoredCredentialShape]> {
  const target = normalize(provider);
  const profiles = store.profiles;
  if (!target || !profiles || typeof profiles !== "object") {
    return [];
  }
  return Object.entries(profiles).flatMap(([profileId, credential]): Array<[string, StoredCredentialShape]> => {
    if (!credential || typeof credential !== "object") {
      return [];
    }
    const owner =
      typeof credential.provider === "string" && credential.provider.trim()
        ? credential.provider
        : profileId.split(":")[0];
    return normalize(owner) === target ? [[profileId, credential]] : [];
  });
}

function toAccountUseStore(store: ParsedDisplayAuthStore, fallbackProvider: string): AccountUseStore {
  const normalizedProfiles: Record<string, AuthProfileCredential> = {};
  for (const [id, cred] of Object.entries(store.profiles ?? {})) {
    if (!cred || typeof cred !== "object") {
      continue;
    }
    const provider =
      typeof cred.provider === "string" && cred.provider.trim()
        ? cred.provider
        : id.includes(":")
          ? id.slice(0, id.indexOf(":"))
          : fallbackProvider;
    normalizedProfiles[id] = { ...cred, provider } as AuthProfileCredential;
  }
  return {
    profiles: normalizedProfiles,
    ...(store.arcUse ? { arcUse: store.arcUse } : {}),
  };
}

/**
 * Stored accounts of `provider` that Arc may actually use (`accountUsableInArc`, Use in Arc T-1206/T-1207): an
 * account switched off in Arc never pools into a provider's billing caption.
 */
function usableProfilesFrom(
  store: ParsedDisplayAuthStore,
  provider: string,
  normalize: (value: string) => string = normalizeProviderKey,
): Array<[string, StoredCredentialShape]> {
  const stored = storedProfilesFrom(store, provider, normalize);
  if (stored.length === 0) {
    return stored;
  }
  const useStore = toAccountUseStore(store, provider);
  return stored.filter(([profileId]) => accountUsableInArc(useStore, profileId));
}

function displayProfileServesModel(cred: StoredCredentialShape, modelId: string | undefined): boolean {
  if (!modelId) {
    return true;
  }
  const servedModels = Array.isArray(cred.servedModels)
    ? cred.servedModels.filter((entry): entry is string => typeof entry === "string")
    : [];
  return virtualAccountServesModel({ ...cred, servedModels } as AuthProfileCredential, modelId);
}

/**
 * Active Arc-usable accounts matched via `normalizeProviderIdForAuth`; switch-off checked at read time (cached parse).
 * When every usable account of the provider is switched off, all of them are used, so the caption still describes them.
 */
function activeUsableProfilesFrom(
  store: ParsedDisplayAuthStore,
  provider: string,
  modelId?: string,
  now = Date.now(),
): Array<[string, StoredCredentialShape]> {
  const usable = usableProfilesFrom(store, provider, normalizeProviderIdForAuth).filter(([, cred]) =>
    displayProfileServesModel(cred, modelId),
  );
  const active = usable.filter(([id]) => !isOperatorDisableActive(store.operatorDisabled?.[id], now));
  return active.length > 0 ? active : usable;
}

/** Shared billing phrase for one stored credential evaluated against `provider` (owner billing + paid extra). */
export function billingPhraseOfCredentialForProvider(params: {
  provider: string;
  credential: StoredCredentialShape | undefined;
  ownerBilling?: OwnerBillingSetting;
  modelId?: string;
  keyless?: boolean;
}): BillingPhrase {
  const accountProvider =
    typeof params.credential?.provider === "string" && params.credential.provider
      ? params.credential.provider
      : params.provider;
  const resolved = params.ownerBilling ? resolveOwnerBilling(params.ownerBilling, params.modelId) : undefined;
  return billingPhraseOfRow({
    accountKind: accountKindForCredential(params.provider, params.credential, params.ownerBilling, params.modelId),
    keyless: params.keyless === true,
    chargedApart: credentialDrawsPaidExtra({
      provider: accountProvider,
      ...(params.credential?.metadata ? { metadata: params.credential.metadata } : {}),
    }),
    ...(resolved && resolved.mode !== "not_set" ? { ownerBilling: resolved.mode } : {}),
  });
}

function storedProfilesOf(provider: string): Array<[string, StoredCredentialShape]> {
  return storedProfilesFrom(readDisplayAuthStore(), provider, normalizeProviderIdForAuth);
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

function isSignInEntry(entry: StoredCredentialShape): boolean {
  return entry.type === "oauth" || entry.type === "token";
}

function servedKindsOfDisplayProfile(
  _store: ParsedDisplayAuthStore,
  _profileId: string,
  credential: StoredCredentialShape,
  fallbackProvider: string,
): readonly RoutingKind[] {
  if (
    credential.via &&
    typeof credential.via === "object" &&
    Array.isArray(credential.servedKinds) &&
    credential.servedKinds.every((k): k is RoutingKind => typeof k === "string")
  ) {
    return credential.servedKinds;
  }
  const signIn = isSignInEntry(credential);
  return kindsServedByAccount({
    provider: typeof credential.provider === "string" && credential.provider ? credential.provider : fallbackProvider,
    signIn,
  });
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
  if (facts && !supportsOwnerBillingProvider(normalized)) {
    const billing = facts.billing ?? impliedBilling(facts.account);
    if (!billing.perToken || !billing.plan) {
      return providerAccountKind(facts, []);
    }
  }
  const store = readDisplayAuthStore();
  const stored = usableProfilesFrom(store, provider);
  if (stored.length === 0) {
    return providerAccountKind(facts, []);
  }
  return aggregateAccountKinds(
    stored.map(([profileId, credential]) =>
      accountKindForCredential(provider, credential, accountOwnerBillingSetting(store, profileId), modelId),
    ),
  );
}

function isStandInKeyCredential(
  store: ParsedDisplayAuthStore,
  profileId: string,
  credential: StoredCredentialShape,
  modelId?: string,
): boolean {
  if (credential.type !== "api_key" || typeof credential.key !== "string") {
    return false;
  }
  if (!isLocalStandInApiKey(credential.key) || runsOnOllamaCloud(modelId)) {
    return false;
  }
  const setting = accountOwnerBillingSetting(store, profileId);
  return !(setting && resolveOwnerBilling(setting, modelId).mode === "pay_per_use");
}

/**
 * The account kind a use of `kind` bills as: the kind of the stored accounts that SERVE that kind
 * (`kindsServedByAccount`, the answer the rule uses), never the provider's best account. Accounts switched off in Arc
 * are skipped so an off sign-in never hides a pay-per-use key (T-1207).
 */
export function accountKindServingKind(provider: string, kind: RoutingKind, modelId?: string): AccountKind | undefined {
  const store = readDisplayAuthStore();
  const stored = activeUsableProfilesFrom(store, provider, modelId);
  if (stored.length === 0) {
    return accountKindServed(provider, modelId);
  }
  const facts = curatedProviderBillingFacts(normalizeProviderKey(provider));
  if (stored.every(([profileId, credential]) => isStandInKeyCredential(store, profileId, credential, modelId))) {
    return providerAccountKind(facts, []);
  }
  const serving = stored.filter(([profileId, credential]) =>
    servedKindsOfDisplayProfile(store, profileId, credential, provider).includes(kind),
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
 * on configurable router/custom connections; for all curated and unset
 * connections, runs the existing `billingPhraseOfRow` path unchanged.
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
  const explicitOwner = ownerBillingPhraseOfProvider(provider, kind, modelId);
  if (explicitOwner !== undefined) {
    return explicitOwner;
  }
  return billingPhraseOfRow({
    accountKind: accountKindServingKind(provider, kind, modelId),
    keyless: false,
    chargedApart: providerDrawsPaidExtra(provider, kind, modelId),
  });
}

/**
 * Explicit owner-set billing phrase for `(provider, kind, modelId?)`, or
 * undefined when the provider is not configurable or no serving stored profile
 * carries an explicit ownerBilling choice (so curated, marker-key, and unset
 * rows keep their existing derivation byte for byte).
 */
export function ownerBillingPhraseOfProvider(
  provider: string,
  kind: RoutingKind,
  modelId?: string,
): BillingPhrase | undefined {
  if (!supportsOwnerBillingProvider(provider)) {
    return undefined;
  }
  const store = readDisplayAuthStore();
  const stored = activeUsableProfilesFrom(store, provider, modelId);
  const serving = stored.filter(([profileId, credential]) =>
    servedKindsOfDisplayProfile(store, profileId, credential, provider).includes(kind),
  );
  const explicitPhrases: BillingPhrase[] = [];
  for (const [profileId, credential] of serving) {
    const setting = accountOwnerBillingSetting(store, profileId);
    if (!setting) {
      continue;
    }
    const resolved = resolveOwnerBilling(setting, modelId);
    if (resolved.mode !== "not_set") {
      explicitPhrases.push(
        billingPhraseOfCredentialForProvider({ provider, credential, ownerBilling: setting, modelId }),
      );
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
export function providerDrawsPaidExtra(provider: string, kind: RoutingKind, modelId?: string): boolean {
  const store = readDisplayAuthStore();
  return activeUsableProfilesFrom(store, provider, modelId).some(
    ([profileId, credential]) =>
      servedKindsOfDisplayProfile(store, profileId, credential, provider).includes(kind) &&
      credentialDrawsPaidExtra({
        provider: typeof credential.provider === "string" && credential.provider ? credential.provider : provider,
        ...(credential.metadata ? { metadata: credential.metadata } : {}),
      }),
  );
}

/**
 * The kind of ONE stored account of this provider, the one a chain entry pins
 * (`provider/model@profile`, the profile id exactly as stored). A key two providers share (a vendor's and its coding
 * plan's) answers for the provider asked about, whichever of the two it is stored under.
 */
export function accountKindOfProfile(provider: string, profileId: string, modelId?: string): AccountKind | undefined {
  const store = readDisplayAuthStore();
  const stored = storedProfilesFrom(store, provider, normalizeProviderIdForAuth).find(
    ([id]) => id === profileId.trim(),
  );
  return stored
    ? accountKindForCredential(provider, stored[1], accountOwnerBillingSetting(store, stored[0]), modelId)
    : undefined;
}

/**
 * The billing phrase of ONE stored account of this provider: the account a turn actually ran on, or the one the
 * chat's next turn runs on (`authProfileOverride`). The per-provider phrase (`billingPhraseServingKind`) reads a
 * provider with a plan sign-in and a pay-per-use key as in-plan, so the chat's "Pay per use" note asks this instead
 * when it knows the account: a turn that moved onto the key says so (T-cbf778d4a8f4, D-1201). The same rule as the
 * provider phrase, for one account: the operator's own billing setting on a router or custom connection first, then
 * the account's kind, with "can cost extra" when this account draws paid extra usage. Undefined when the store holds
 * no such account of this provider.
 */
export function billingPhraseOfAccount(
  provider: string,
  profileId: string,
  modelId?: string,
): BillingPhrase | undefined {
  if (isFixtureProvider(provider)) {
    return "free";
  }
  const store = readDisplayAuthStore();
  const stored = storedProfilesFrom(store, provider, normalizeProviderIdForAuth).find(
    ([id]) => id === profileId.trim(),
  );
  if (!stored) {
    return undefined;
  }
  const [id, credential] = stored;
  const setting = accountOwnerBillingSetting(store, id);
  const explicit = setting ? resolveOwnerBilling(setting, modelId) : undefined;
  const accountProvider =
    typeof credential.provider === "string" && credential.provider ? credential.provider : provider;
  const chargedApart = credentialDrawsPaidExtra({
    provider: accountProvider,
    ...(credential.metadata ? { metadata: credential.metadata } : {}),
  });
  if (explicit && explicit.mode !== "not_set") {
    return billingPhraseOfRow({
      accountKind: accountKindForCredential(provider, credential, setting, modelId),
      ownerBilling: explicit.mode,
      chargedApart,
    });
  }
  return billingPhraseOfRow({
    accountKind: accountKindForCredential(provider, credential, setting, modelId),
    keyless: false,
    chargedApart,
  });
}

/** The provider of one stored account, as `storedProfilesFrom` matches it (its own `provider`, else its id's prefix). */
export function storedAccountProvider(profileId: string): string | undefined {
  const id = profileId.trim();
  const credential = id ? readDisplayAuthStore().profiles?.[id] : undefined;
  if (!credential || typeof credential !== "object") {
    return undefined;
  }
  const colon = id.indexOf(":");
  return (
    normalizeProviderKey(credential.provider) ||
    (colon > 0 ? normalizeProviderKey(id.slice(0, colon)) : "") ||
    undefined
  );
}

/** The ids of every stored account that serves this provider, one stored under its coding plan included, in store order. */
export function storedAccountIdsOf(provider: string): string[] {
  return storedProfilesOf(provider).map(([id]) => id);
}

/**
 * True when models of this provider are plan-billed on this instance: its
 * account kind is "subscription" (curated plan or operator-set Flat rate).
 */
export function isSubscriptionServed(provider: string, modelId?: string): boolean {
  return accountKindServed(provider, modelId) === "subscription";
}
