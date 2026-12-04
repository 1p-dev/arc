/**
 * Pure leaf reader and eligibility check for operator-set router/custom
 * connection billing (`canon/owner-billing.ts`, A-1129-01, D-1130).
 *
 * Deliberately imports neither `store.ts`, nor `providers/store.ts`, nor
 * generated plugin metadata, nor the config module so turn-path leaves
 * (`routability.ts`, `subscription-served.ts`, `account-plan-predicate.ts`)
 * can read it without widening the import graph.
 */

import { isFixtureProvider } from "../../canon/fixture-providers.js";
import {
  type OwnerBillingEntry,
  type OwnerBillingSetting,
  type OwnerBillingView,
  type ResolvedOwnerBilling,
  resolveOwnerBilling,
} from "../../canon/owner-billing.js";
import { isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import { curatedProviderBillingFacts } from "../../catalog/curated-models.js";
import {
  deriveRouterAccounts,
  getRouterManagementView,
  isRouterDerivedProfile,
} from "../providers/router-management-view.js";
import type { RouterManagementAccount, RouterManagementView } from "../providers/router-provider.types.js";
import { routerDerivedProfileId } from "../providers/router-upstreams.js";

type StoredProfileLike = { type?: unknown; provider?: unknown; metadata?: Record<string, unknown>; via?: unknown };

/**
 * Router account service types whose OAuth sign-ins represent a subscription
 * plan (moved from `suggestedRouterBilling`, accounts-rework-plan slice 3).
 * API-key accounts (`signIn !== true`), unknown services, and key-only services
 * never inherit billing from their router and stay pay per use unless explicitly
 * set on the account itself.
 */
export const ROUTER_SUBSCRIPTION_SERVICES: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "antigravity",
  "xai",
  "grok",
  "kimi",
]);

const ROUTER_SUBSCRIPTION_SERVICE_LABELS: Readonly<Record<string, string>> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  xai: "Grok",
  grok: "Grok",
  kimi: "Kimi",
};

/** One derived sign-in account that currently inherits its router connection's billing. */
export type RouterBillingInheritingAccount = {
  profileId: string;
  prefix: string;
  service: string;
};

/**
 * True when one account behind a router is a subscription sign-in that may
 * inherit its router's billing setting (`claude`, `codex`, `antigravity`,
 * `xai`, `grok`, `kimi` with `signIn === true`). Key-type accounts and any
 * other service stay pay per use unless explicitly set.
 */
export function isRouterSubscriptionAccount(account: { type?: unknown; signIn?: unknown } | undefined): boolean {
  if (!account || account.signIn !== true || typeof account.type !== "string") {
    return false;
  }
  return ROUTER_SUBSCRIPTION_SERVICES.has(account.type.trim().toLowerCase());
}

/**
 * True when `profileId` is a router-derived subscription sign-in (`signIn: true`
 * on a subscription service in the router's management view). Fails closed to
 * false for non-derived profiles, custom keys, pooled router connections, API-key
 * accounts, non-subscription services, or when the management view is absent or
 * ambiguous.
 */
export function isDerivedRouterSubscriptionProfile(
  store: OwnerBillingStoreView | undefined,
  profileId: string,
): boolean {
  if (!store?.profiles || !profileId) {
    return false;
  }
  const profiles = store.profiles as Record<string, unknown>;
  if (!isRouterDerivedProfile(profiles, profileId)) {
    return false;
  }
  const raw = profiles[profileId];
  if (!raw || typeof raw !== "object") {
    return false;
  }
  const entry = raw as StoredProfileLike;
  const provider = profileProviderOf(entry, profileId);
  if (!supportsOwnerBillingProvider(provider, entry)) {
    return false;
  }
  const match = findDerivedRouterManagementAccount(provider, profileId, profiles);
  return isRouterSubscriptionAccount(match?.account);
}

export type OwnerBillingStoreView = {
  profiles?: Readonly<Record<string, unknown>>;
  ownerBilling?: Readonly<Record<string, OwnerBillingSetting>>;
};

/**
 * Provider-name-free eligibility rule for the operator billing setting:
 * - Machine sign-ins, fixture providers, voice-only providers, and every
 *   curated catalogue provider (including `player-one-provider`, which bills
 *   through `1p-platform`) are not configurable here.
 * - Custom and self-hosted router connections with no signed catalogue billing
 *   entry (e.g., CLIProxyAPI, custom OpenAI-compatible/Anthropic endpoints)
 *   ARE configurable.
 */
export function supportsOwnerBillingProvider(provider: string, entry?: StoredProfileLike): boolean {
  const normalized = typeof provider === "string" ? provider.trim().toLowerCase() : "";
  if (!normalized) {
    return false;
  }
  if (entry?.type === "machine" || isFixtureProvider(normalized) || isVoiceOnlyProvider(normalized)) {
    return false;
  }
  // Virtual accounts backed by a router/adapter (`credential.via`) carry their
  // real upstream provider (e.g. `anthropic`, `openai-codex`) and may carry an
  // explicit `ownerBilling` override (such as `pay_per_use` preserved across
  // migration or set by the operator). Honor it rather than discarding it on
  // curated upstream provider IDs.
  if (entry?.via !== undefined && entry.via !== null) {
    return true;
  }
  return curatedProviderBillingFacts(normalized) === undefined;
}

function profileProviderOf(entry: StoredProfileLike | undefined, profileId: string): string {
  const explicit = typeof entry?.provider === "string" ? entry.provider.trim() : "";
  if (explicit) {
    return explicit;
  }
  const colon = profileId.indexOf(":");
  return colon > 0 ? profileId.slice(0, colon).trim() : "";
}

const uniquePrefixAccountsByView = new WeakMap<RouterManagementView, Map<string, RouterManagementAccount>>();

function uniquePrefixAccountsOf(view: RouterManagementView): Map<string, RouterManagementAccount> {
  const cached = uniquePrefixAccountsByView.get(view);
  if (cached) {
    return cached;
  }
  const counts = new Map<string, number>();
  for (const account of view.accounts) {
    if (account.prefix) {
      counts.set(account.prefix, (counts.get(account.prefix) ?? 0) + 1);
    }
  }
  const byPrefix = new Map<string, RouterManagementAccount>();
  for (const account of view.accounts) {
    const prefix = account.prefix;
    if (prefix && prefix !== "default" && counts.get(prefix) === 1) {
      byPrefix.set(prefix, account);
    }
  }
  uniquePrefixAccountsByView.set(view, byPrefix);
  return byPrefix;
}

function findDerivedRouterManagementAccount(
  provider: string,
  profileId: string,
  storedProfiles: Record<string, unknown> | undefined,
): { account: RouterManagementAccount; prefix: string } | undefined {
  const view = getRouterManagementView(provider);
  if (!view) {
    return undefined;
  }
  const colon = profileId.indexOf(":");
  if (colon <= 0) {
    return undefined;
  }
  const prefix = profileId.slice(colon + 1);
  if (!prefix || routerDerivedProfileId(provider, prefix) !== profileId) {
    return undefined;
  }
  const live = uniquePrefixAccountsOf(view).get(prefix);
  if (live) {
    return { account: live, prefix };
  }
  // A listed 0-model account has no live prefix yet (disabled in the router, or still loading after a restart);
  // resolve it through deriveRouterAccounts so its carried routerRef keeps inherited billing intact (review-812 P2-2).
  const derived = deriveRouterAccounts(provider, view, { storedProfiles }).find(
    (candidate) => candidate.profileId === profileId,
  );
  if (!derived) {
    return undefined;
  }
  const carried = view.accounts.find((account) => account.ref === derived.ref);
  return carried ? { account: carried, prefix: derived.prefix } : undefined;
}

function inheritedRouterBillingSetting(
  store: OwnerBillingStoreView,
  profileId: string,
  entry: StoredProfileLike,
): { from: string; setting: OwnerBillingSetting } | undefined {
  const profiles = store.profiles as Record<string, unknown> | undefined;
  if (!isRouterDerivedProfile(profiles, profileId)) {
    return undefined;
  }
  const from = typeof entry.metadata?.routerDerivedFrom === "string" ? entry.metadata.routerDerivedFrom.trim() : "";
  const routerRaw = from ? profiles?.[from] : undefined;
  if (!routerRaw || typeof routerRaw !== "object") {
    return undefined;
  }
  const routerEntry = routerRaw as StoredProfileLike;
  if (!supportsOwnerBillingProvider(profileProviderOf(routerEntry, from), routerEntry)) {
    return undefined;
  }
  const routerSetting = store.ownerBilling?.[from];
  if (!routerSetting?.default && !routerSetting?.models) {
    return undefined;
  }
  const match = findDerivedRouterManagementAccount(profileProviderOf(entry, profileId), profileId, profiles);
  if (!isRouterSubscriptionAccount(match?.account)) {
    return undefined;
  }
  return {
    from,
    setting: {
      ...(routerSetting.default ? { default: routerSetting.default } : {}),
      ...(routerSetting.models ? { models: routerSetting.models } : {}),
    },
  };
}

function mergeOwnerBillingSettings(
  inherited: OwnerBillingSetting,
  own: OwnerBillingSetting | undefined,
): OwnerBillingSetting | undefined {
  const mergedDefault = own?.default ?? inherited.default;
  const ownModels = own?.models;
  const inheritedModels = inherited.models;
  let mergedModels: Record<string, OwnerBillingEntry> | undefined;
  if (inheritedModels || ownModels) {
    const out: Record<string, OwnerBillingEntry> = {};
    const ownLower = new Set(Object.keys(ownModels ?? {}).map((key) => key.trim().toLowerCase()));
    for (const [key, value] of Object.entries(inheritedModels ?? {})) {
      if (!ownLower.has(key.trim().toLowerCase())) {
        out[key] = value;
      }
    }
    for (const [key, value] of Object.entries(ownModels ?? {})) {
      out[key] = value;
    }
    if (Object.keys(out).length > 0) {
      mergedModels = out;
    }
  }
  if (!mergedDefault && !mergedModels) {
    return undefined;
  }
  return {
    ...(mergedDefault ? { default: mergedDefault } : {}),
    ...(mergedModels ? { models: mergedModels } : {}),
  };
}

/**
 * Effective ownerBilling entry for `profileId`, or undefined when absent or not
 * eligible. A router-derived subscription sign-in with no default (or agent
 * clear) of its own inherits its router connection's setting; an explicit
 * setting on the account always wins, and key-type accounts stay pay per use.
 */
export function accountOwnerBillingSetting(
  store: OwnerBillingStoreView | undefined,
  profileId: string,
): OwnerBillingSetting | undefined {
  if (!store?.profiles || !profileId) {
    return undefined;
  }
  const raw = store.profiles[profileId];
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const entry = raw as StoredProfileLike;
  if (!supportsOwnerBillingProvider(profileProviderOf(entry, profileId), entry)) {
    return undefined;
  }
  const own = store.ownerBilling?.[profileId];
  // An explicit account default always wins; an agent's Not-set clear trace
  // also blocks inheritance so clearing a pay-per-use account can never
  // silently fall back to flat rate without the operator's approval card.
  if (own?.default || own?.cleared) {
    return own;
  }
  const inherited = inheritedRouterBillingSetting(store, profileId, entry);
  return inherited ? mergeOwnerBillingSettings(inherited.setting, own) : own;
}

/** Resolved effective owner billing mode for one stored profile (and optional model id). */
export function resolveStoredProfileOwnerBilling(
  store: OwnerBillingStoreView | undefined,
  profileId: string,
  modelId?: string,
): ResolvedOwnerBilling {
  return resolveOwnerBilling(accountOwnerBillingSetting(store, profileId), modelId);
}

/**
 * Derived subscription sign-in accounts behind `connectionProfileId` that have
 * no own default (or agent `cleared` trace) — and, when `modelId` is supplied,
 * no own per-model override for that model — so a billing change on
 * `connectionProfileId` will also change how they bill (review-813 P2-2).
 */
export function routerBillingInheritingAccounts(
  store: OwnerBillingStoreView | undefined,
  connectionProfileId: string,
  modelId?: string,
): RouterBillingInheritingAccount[] {
  if (!store?.profiles || !connectionProfileId) {
    return [];
  }
  const routerRaw = store.profiles[connectionProfileId];
  if (!routerRaw || typeof routerRaw !== "object") {
    return [];
  }
  const routerEntry = routerRaw as StoredProfileLike;
  if (!supportsOwnerBillingProvider(profileProviderOf(routerEntry, connectionProfileId), routerEntry)) {
    return [];
  }
  const profiles = store.profiles as Record<string, unknown>;
  const targetModelLower = typeof modelId === "string" ? modelId.trim().toLowerCase() : "";
  const inheriting: RouterBillingInheritingAccount[] = [];
  for (const [profileId, raw] of Object.entries(profiles)) {
    if (!raw || typeof raw !== "object" || !isRouterDerivedProfile(profiles, profileId)) {
      continue;
    }
    const entry = raw as StoredProfileLike;
    const from = typeof entry.metadata?.routerDerivedFrom === "string" ? entry.metadata.routerDerivedFrom.trim() : "";
    if (from !== connectionProfileId) {
      continue;
    }
    const provider = profileProviderOf(entry, profileId);
    if (!supportsOwnerBillingProvider(provider, entry)) {
      continue;
    }
    const own = store.ownerBilling?.[profileId];
    if (own?.default || own?.cleared) {
      continue;
    }
    if (
      targetModelLower &&
      Object.keys(own?.models ?? {}).some((key) => key.trim().toLowerCase() === targetModelLower)
    ) {
      continue;
    }
    const match = findDerivedRouterManagementAccount(provider, profileId, profiles);
    if (!match || !isRouterSubscriptionAccount(match.account)) {
      continue;
    }
    const serviceKey = match.account.type.trim().toLowerCase();
    inheriting.push({
      profileId,
      prefix: match.prefix,
      service: ROUTER_SUBSCRIPTION_SERVICE_LABELS[serviceKey] ?? match.account.type.trim(),
    });
  }
  return inheriting;
}

/**
 * Accounts-page / read-only projection for one stored profile; undefined when not configurable.
 * Pass `{ inherit: false }` to inspect only the account's own stored setting without router
 * inheritance (used by the agent approval-card guard so inheriting flat rate cannot let an agent
 * write an own flat-rate/free entry without the operator's card, review-813 P2-1).
 */
export function accountOwnerBillingView(
  store: OwnerBillingStoreView | undefined,
  profileId: string,
  options?: { inherit?: boolean },
): OwnerBillingView | undefined {
  if (!store?.profiles || !profileId) {
    return undefined;
  }
  const raw = store.profiles[profileId];
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const entry = raw as StoredProfileLike;
  if (!supportsOwnerBillingProvider(profileProviderOf(entry, profileId), entry)) {
    return undefined;
  }
  const own = store.ownerBilling?.[profileId];
  const inherited =
    options?.inherit === false || own?.default || own?.cleared
      ? undefined
      : inheritedRouterBillingSetting(store, profileId, entry);
  const setting = inherited ? mergeOwnerBillingSettings(inherited.setting, own) : own;
  const ownCleared = own?.cleared;
  return {
    configurable: true,
    ...(setting?.default ? { default: setting.default } : {}),
    models: { ...setting?.models },
    ...(ownCleared && !setting?.default ? { cleared: ownCleared } : {}),
    ...(inherited ? { inheritedFrom: inherited.from } : {}),
  };
}
