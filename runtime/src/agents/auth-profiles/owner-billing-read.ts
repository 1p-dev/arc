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
  findOwnerBillingModelEntry,
  type OwnerBillingModelYes,
  type OwnerBillingSetting,
  type OwnerBillingView,
  type ResolvedOwnerBilling,
  resolveOwnerBilling,
} from "../../canon/owner-billing.js";
import { isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import { accountUseOf, type RoutingKind } from "../../canon/routing-kinds.js";
import { curatedProviderBillingFacts } from "../../catalog/curated-models.js";

type StoredProfileLike = { type?: unknown; provider?: unknown; metadata?: Record<string, unknown>; via?: unknown };

export type OwnerBillingStoreView = {
  profiles?: Readonly<Record<string, unknown>>;
  ownerBilling?: Readonly<Record<string, OwnerBillingSetting>>;
};

/**
 * Provider-name-free eligibility rule for the operator billing setting:
 * - Machine sign-ins, fixture providers, voice-only providers, and every
 *   curated catalogue provider (including `player-one-provider`, which bills
 *   through the platform repo) are not configurable here.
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

/**
 * Effective ownerBilling entry for `profileId`, or undefined when absent or not
 * eligible. Virtual accounts behind a router store their real upstream provider
 * and canon `accountKind` directly, so no router billing inheritance runs here;
 * an agent's `cleared` trace remains preserved and conservative (`not_set`).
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
  return store.ownerBilling?.[profileId];
}

/** The operator's yes to one Pay per use model on this account for a use, when one is recorded. */
export function modelYesOf(
  store: OwnerBillingStoreView | undefined,
  profileId: string,
  modelId: string | undefined,
  kind: RoutingKind,
): OwnerBillingModelYes | undefined {
  return findOwnerBillingModelEntry(accountOwnerBillingSetting(store, profileId), modelId)?.yes?.[accountUseOf(kind)];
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
 * Accounts-page / read-only projection for one stored profile; undefined when not configurable.
 * Keeps `own.cleared` visible when no default is set so an agent's `not_set` clear remains
 * traceable and conservative.
 */
export function accountOwnerBillingView(
  store: OwnerBillingStoreView | undefined,
  profileId: string,
  _options?: { inherit?: boolean },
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
  const ownCleared = own?.cleared;
  return {
    configurable: true,
    ...(own?.default ? { default: own.default } : {}),
    models: { ...own?.models },
    ...(ownCleared && !own?.default ? { cleared: ownCleared } : {}),
  };
}
