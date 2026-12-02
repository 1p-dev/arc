import type { RoutableKind } from "../../canon/account-routability.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { findNormalizedProviderValue, normalizeProviderId, normalizeProviderIdForAuth } from "../model-selection.js";
import { planRowAccounts } from "../providers/player-one-plan-in-use.js";
import { evaluateStoredCredentialEligibility, type AuthCredentialReasonCode } from "./credential-state.js";
import { dedupeProfileIds, listProfilesForProvider } from "./profiles.js";
import { type AccountUse, partitionRoutableProfiles } from "./routability.js";
import type { AuthProfileStore } from "./types.js";
import { clearExpiredCooldowns, isProfileInCooldown, resolveProfileUnusableUntil } from "./usage.js";

export type AuthProfileEligibilityReasonCode =
  | AuthCredentialReasonCode
  | "profile_missing"
  | "provider_mismatch"
  | "mode_mismatch";

export type AuthProfileEligibility = {
  eligible: boolean;
  reasonCode: AuthProfileEligibilityReasonCode;
};

export function resolveAuthProfileEligibility(params: {
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  profileId: string;
  now?: number;
}): AuthProfileEligibility {
  const providerAuthKey = normalizeProviderIdForAuth(params.provider);
  const cred = params.store.profiles[params.profileId];
  if (!cred) {
    return { eligible: false, reasonCode: "profile_missing" };
  }
  if (normalizeProviderIdForAuth(cred.provider) !== providerAuthKey) {
    return { eligible: false, reasonCode: "provider_mismatch" };
  }
  const profileConfig = params.cfg?.auth?.profiles?.[params.profileId];
  if (profileConfig) {
    if (normalizeProviderIdForAuth(profileConfig.provider) !== providerAuthKey) {
      return { eligible: false, reasonCode: "provider_mismatch" };
    }
    if (profileConfig.mode !== cred.type) {
      const oauthCompatible = profileConfig.mode === "oauth" && cred.type === "token";
      if (!oauthCompatible) {
        return { eligible: false, reasonCode: "mode_mismatch" };
      }
    }
  }
  const credentialEligibility = evaluateStoredCredentialEligibility({
    credential: cred,
    now: params.now,
  });
  return {
    eligible: credentialEligibility.eligible,
    reasonCode: credentialEligibility.reasonCode,
  };
}

export type AuthProfileOrderParams = {
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  preferredProfile?: string;
  /**
   * The kind of use that is choosing by itself. When set, an account that is
   * not routable for it (canon/account-routability.ts) leaves the order, unless
   * `named` names it: an account named on purpose always serves. A call that
   * leaves it unset (the usage meters, the account labels, every kind but chat
   * until its phase) reads every account, as before.
   */
  routableFor?: RoutableKind;
  /** Accounts chosen on purpose for this call: a pin, `provider/model@profile`. */
  named?: readonly string[];
  /**
   * Only API keys: the call cannot carry a sign-in (`resolveApiKeyForProvider`'s
   * `apiKeyOnly`). Applied before the kind's partition, so its answer when
   * every account is kept out is among the keys: a provider whose routable
   * account is a sign-in still hands a call that may use a kept-out key its
   * key, rather than a sign-in the call then skips.
   */
  apiKeyOnly?: boolean;
  /**
   * Who chose the provider, with `routableFor` (`partitionRoutableProfiles`):
   * an `automatic` use whose order holds no routable account, and whose
   * provider has none outside it, gets no account. Unset: the order is
   * returned whole then, as before.
   */
  use?: AccountUse;
  /**
   * The accounts to order, in this order, in place of the provider's stored or configured order: a coding harness's
   * own list (`gateway/harness-pool/list.ts`). Nothing else joins it. The same eligibility check applies, and a cooling
   * account goes after those that can serve, as in any explicit order.
   */
  listed?: readonly string[];
};

export function resolveAuthProfileOrder(params: AuthProfileOrderParams): string[] {
  return resolveAuthProfileOrderForUse(params).order;
}

/**
 * The account order, and whether an automatic use was refused because every account it could take is kept out of
 * the kind (`refused`), which the key pick words as the provider access seam's `kept-out`.
 */
export function resolveAuthProfileOrderForUse(params: AuthProfileOrderParams): { order: string[]; refused?: true } {
  const full = resolveFullAuthProfileOrder(params);
  const isKey = (id: string) => params.store.profiles[id]?.type === "api_key";
  const order = params.apiKeyOnly ? full.filter(isKey) : full;
  if (!params.routableFor || order.length === 0) {
    return { order };
  }
  const partition = partitionRoutableProfiles({
    store: params.store,
    provider: params.provider,
    kind: params.routableFor,
    order,
    named: params.named,
    outside: usableAccountsOutside(params, full),
    ...(params.use ? { use: params.use } : {}),
    ...(params.apiKeyOnly ? { only: isKey } : {}),
  });
  return { order: partition.routable, ...(partition.refused ? { refused: true as const } : {}) };
}

/**
 * The provider's accounts a stored order leaves out that could serve now, as the order would have held them: eligible
 * by the same check (the credential, the config's provider and mode), never one the operator switched off, and those
 * not cooling down first. The partition takes the routable ones only when nothing in the order may serve the kind.
 */
function usableAccountsOutside(params: AuthProfileOrderParams, full: readonly string[]): string[] {
  const now = Date.now();
  const listed = new Set(full);
  const usable = listProfilesForProvider(params.store, params.provider).filter(
    (profileId) =>
      !listed.has(profileId) &&
      !isOperatorDisableActive(params.store.operatorDisabled?.[profileId], now) &&
      resolveAuthProfileEligibility({
        cfg: params.cfg,
        store: params.store,
        provider: normalizeProviderIdForAuth(params.provider),
        profileId,
        now,
      }).eligible,
  );
  return [
    ...usable.filter((profileId) => !isProfileInCooldown(params.store, profileId)),
    ...usable.filter((profileId) => isProfileInCooldown(params.store, profileId)),
  ];
}

function resolveFullAuthProfileOrder(params: AuthProfileOrderParams): string[] {
  const { cfg, store, provider, preferredProfile } = params;
  const providerKey = normalizeProviderId(provider);
  const providerAuthKey = normalizeProviderIdForAuth(provider);
  const now = Date.now();

  // Clear any cooldowns that have expired since the last check so profiles
  // get a fresh error count and are not immediately re-penalized on the
  // next transient failure. See #3604.
  clearExpiredCooldowns(store, now);
  const storedOrder = findNormalizedProviderValue(store.order, providerKey);
  const configuredOrder = findNormalizedProviderValue(cfg?.auth?.order, providerKey);
  const explicitOrder = params.listed ? [...params.listed] : (storedOrder ?? configuredOrder);
  const explicitProfiles = cfg?.auth?.profiles
    ? Object.entries(cfg.auth.profiles)
        .filter(([, profile]) => normalizeProviderIdForAuth(profile.provider) === providerAuthKey)
        .map(([profileId]) => profileId)
    : [];
  const managedInfrastructureFallbacks = listProfilesForProvider(store, provider).filter((profileId) =>
    store.profiles[profileId]?.metadata?.vaultManaged?.startsWith("managed-infrastructure-"),
  );
  // Managed infrastructure credentials used to sit behind the profile set as
  // an ENV fallback. Keep that availability contract even when an operator has
  // an explicit profile list, while preserving their chosen profiles first.
  const hasExplicitProfileSet = Boolean(explicitOrder) || explicitProfiles.length > 0;
  const baseOrder = params.listed
    ? dedupeProfileIds([...params.listed])
    : hasExplicitProfileSet
      ? dedupeProfileIds([...(explicitOrder ?? explicitProfiles), ...managedInfrastructureFallbacks])
      : listProfilesForProvider(store, provider);
  if (baseOrder.length === 0) {
    return [];
  }

  const isValidProfile = (profileId: string): boolean =>
    resolveAuthProfileEligibility({
      cfg,
      store,
      provider: providerAuthKey,
      profileId,
      now,
    }).eligible;
  let filtered = baseOrder.filter(isValidProfile);

  // Repair config/store profile-id drift from older setup flows:
  // if configured profile ids no longer exist in auth-profiles.json, scan the
  // provider's stored credentials and use any valid entries.
  const allBaseProfilesMissing = baseOrder.every((profileId) => !store.profiles[profileId]);
  if (!params.listed && filtered.length === 0 && explicitProfiles.length > 0 && allBaseProfilesMissing) {
    const storeProfiles = listProfilesForProvider(store, provider);
    filtered = storeProfiles.filter(isValidProfile);
  }

  // While a plan's model is offered, only that plan's account serves Player One Provider: the plan row sends its
  // real model id, which another plan's key may not hold (trust review of #782, P3-1), and is priced at $0, which an
  // operator's own key of the provider is not. Every other account of the provider leaves the order.
  const deduped = planRowAccounts(provider, dedupeProfileIds(filtered));

  // If user specified explicit order (store override or config), respect it
  // exactly, but still apply cooldown sorting to avoid repeatedly selecting
  // known-bad/rate-limited keys as the first candidate.
  if (explicitOrder && explicitOrder.length > 0) {
    // ...but still respect cooldown tracking to avoid repeatedly selecting a
    // known-bad/rate-limited key as the first candidate.
    const available: string[] = [];
    const inCooldown: Array<{ profileId: string; cooldownUntil: number }> = [];

    for (const profileId of deduped) {
      if (isProfileInCooldown(store, profileId)) {
        const cooldownUntil = resolveProfileUnusableUntil(store.usageStats?.[profileId] ?? {}) ?? now;
        inCooldown.push({ profileId, cooldownUntil });
      } else {
        available.push(profileId);
      }
    }

    const cooldownSorted = inCooldown
      .toSorted((a, b) => a.cooldownUntil - b.cooldownUntil)
      .map((entry) => entry.profileId);

    const ordered = [...available, ...cooldownSorted];

    // Still put preferredProfile first if specified -- but only when it is NOT
    // itself in cooldown, so a stale preference can never outrank a healthy
    // account. (A cooled preference stays in its cooldown-sorted position.)
    if (preferredProfile && ordered.includes(preferredProfile) && !isProfileInCooldown(store, preferredProfile)) {
      return [preferredProfile, ...ordered.filter((e) => e !== preferredProfile)];
    }
    return ordered;
  }

  // Otherwise, use round-robin: sort by lastUsed (oldest first)
  // preferredProfile goes first if specified (for explicit user choice)
  // lastGood is NOT prioritized - that would defeat round-robin
  const sorted = orderProfilesByMode(deduped, store);

  // Only front-load an explicit preference that is not itself cooled, so a
  // cooled pin cannot outrank a healthy account (it keeps its cooldown-sorted
  // place in `sorted`).
  if (preferredProfile && sorted.includes(preferredProfile) && !isProfileInCooldown(store, preferredProfile)) {
    return [preferredProfile, ...sorted.filter((e) => e !== preferredProfile)];
  }

  return sorted;
}

function orderProfilesByMode(order: string[], store: AuthProfileStore): string[] {
  const now = Date.now();

  // Partition into available and in-cooldown
  const available: string[] = [];
  const inCooldown: string[] = [];

  for (const profileId of order) {
    if (isProfileInCooldown(store, profileId)) {
      inCooldown.push(profileId);
    } else {
      available.push(profileId);
    }
  }

  // Sort available profiles by type preference, then by lastUsed (oldest first = round-robin within type)
  const scored = available.map((profileId) => {
    const type = store.profiles[profileId]?.type;
    const managedInfrastructure = store.profiles[profileId]?.metadata?.vaultManaged?.startsWith(
      "managed-infrastructure-",
    )
      ? 1
      : 0;
    const typeScore = type === "oauth" ? 0 : type === "token" ? 1 : type === "api_key" ? 2 : 3;
    const lastUsed = store.usageStats?.[profileId]?.lastUsed ?? 0;
    return { profileId, managedInfrastructure, typeScore, lastUsed };
  });

  // Infrastructure credentials are gateway-managed fallbacks, matching their
  // former ENV precedence after operator-owned profiles. Other profiles retain
  // the normal type preference and round-robin order.
  const sorted = scored
    .toSorted((a, b) => {
      if (a.managedInfrastructure !== b.managedInfrastructure) {
        return a.managedInfrastructure - b.managedInfrastructure;
      }
      // First by type (oauth > token > api_key)
      if (a.typeScore !== b.typeScore) {
        return a.typeScore - b.typeScore;
      }
      // Then by lastUsed (oldest first)
      return a.lastUsed - b.lastUsed;
    })
    .map((entry) => entry.profileId);

  // Append cooldown profiles at the end (sorted by cooldown expiry, soonest first)
  const cooldownSorted = inCooldown
    .map((profileId) => ({
      profileId,
      cooldownUntil: resolveProfileUnusableUntil(store.usageStats?.[profileId] ?? {}) ?? now,
    }))
    .toSorted((a, b) => a.cooldownUntil - b.cooldownUntil)
    .map((entry) => entry.profileId);

  return [...sorted, ...cooldownSorted];
}
