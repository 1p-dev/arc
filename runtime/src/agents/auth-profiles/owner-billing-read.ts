/**
 * Pure leaf reader and eligibility check for operator-set router/custom
 * connection billing (`canon/owner-billing.ts`, A-1129-01, D-1130).
 *
 * Deliberately imports neither `store.ts`, nor `providers/store.ts`, nor the
 * config module so turn-path leaves (`routability.ts`, `subscription-served.ts`,
 * `account-plan-predicate.ts`) can read it without widening the import graph.
 */

import { isFixtureProvider } from "../../canon/fixture-providers.js";
import {
  type OwnerBillingSetting,
  type OwnerBillingView,
  type ResolvedOwnerBilling,
  resolveOwnerBilling,
} from "../../canon/owner-billing.js";
import { isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import { curatedProviderBillingFacts } from "../../catalog/curated-models.js";
import { GENERATED_BUNDLED_PLUGIN_METADATA } from "../../plugins/bundled-plugin-metadata.generated.js";

type StoredProfileLike = { type?: unknown; provider?: unknown };

export type OwnerBillingStoreView = {
  profiles?: Readonly<Record<string, unknown>>;
  ownerBilling?: Readonly<Record<string, OwnerBillingSetting>>;
};

let cachedRouterProviders: ReadonlySet<string> | undefined;

function bundledRouterProviderIds(): ReadonlySet<string> {
  if (cachedRouterProviders) {
    return cachedRouterProviders;
  }
  const ids = new Set<string>();
  for (const entry of GENERATED_BUNDLED_PLUGIN_METADATA) {
    const map = (entry.manifest as { providerRouter?: Record<string, unknown> }).providerRouter;
    if (!map || typeof map !== "object") {
      continue;
    }
    for (const providerId of Object.keys(map)) {
      const normalized = providerId.trim().toLowerCase();
      if (normalized) {
        ids.add(normalized);
      }
    }
  }
  cachedRouterProviders = ids;
  return ids;
}

/** True when a bundled plugin declares router hooks (`providerRouter`) for this provider id. */
export function isBundledRouterProvider(provider: string): boolean {
  const normalized = provider.trim().toLowerCase();
  return normalized.length > 0 && bundledRouterProviderIds().has(normalized);
}

/**
 * Provider-name-free eligibility rule for the operator billing setting:
 * - Machine sign-ins, fixture providers, voice-only providers, and `included: true`
 *   catalogue providers are never configurable here.
 * - Custom connections (no signed catalogue billing entry) and router-capable
 *   plugin providers ARE configurable.
 * - Curated non-router providers (Anthropic, OpenAI, Google, xAI, ...) keep
 *   their catalogue billing rules and are not configurable here.
 */
export function supportsOwnerBillingProvider(provider: string, entry?: StoredProfileLike): boolean {
  const normalized = typeof provider === "string" ? provider.trim().toLowerCase() : "";
  if (!normalized) {
    return false;
  }
  if (entry?.type === "machine" || isFixtureProvider(normalized) || isVoiceOnlyProvider(normalized)) {
    return false;
  }
  const facts = curatedProviderBillingFacts(normalized);
  if (facts?.included === true) {
    return false;
  }
  if (!facts) {
    return true;
  }
  return isBundledRouterProvider(normalized);
}

function profileProviderOf(entry: StoredProfileLike | undefined, profileId: string): string {
  const explicit = typeof entry?.provider === "string" ? entry.provider.trim() : "";
  if (explicit) {
    return explicit;
  }
  const colon = profileId.indexOf(":");
  return colon > 0 ? profileId.slice(0, colon).trim() : "";
}

/** Stored ownerBilling entry for `profileId`, or undefined when absent or not eligible. */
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
  return store.ownerBilling?.[profileId];
}

/** Resolved effective owner billing mode for one stored profile (and optional model id). */
export function resolveStoredProfileOwnerBilling(
  store: OwnerBillingStoreView | undefined,
  profileId: string,
  modelId?: string,
): ResolvedOwnerBilling {
  return resolveOwnerBilling(accountOwnerBillingSetting(store, profileId), modelId);
}

/** Accounts-page / read-only projection for one stored profile; undefined when not configurable. */
export function accountOwnerBillingView(
  store: OwnerBillingStoreView | undefined,
  profileId: string,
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
  const setting = store.ownerBilling?.[profileId];
  return {
    configurable: true,
    ...(setting?.default ? { default: setting.default } : {}),
    models: { ...(setting?.models ?? {}) },
  };
}
