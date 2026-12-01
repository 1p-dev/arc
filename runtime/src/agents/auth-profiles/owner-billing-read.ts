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
  type OwnerBillingSetting,
  type OwnerBillingView,
  type ResolvedOwnerBilling,
  resolveOwnerBilling,
} from "../../canon/owner-billing.js";
import { isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import { curatedProviderBillingFacts } from "../../catalog/curated-models.js";

type StoredProfileLike = { type?: unknown; provider?: unknown };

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
    models: { ...setting?.models },
    ...(setting?.cleared && !setting.default ? { cleared: setting.cleared } : {}),
  };
}
