import type { RoutableKind } from "../../canon/account-routability.js";
import type { AvailabilityContext } from "../../canon/availability-verdict.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import { PLAYER_ONE_VOICE_PROVIDER_ID } from "../../canon/player-one-voice.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { findNormalizedProviderValue, normalizeProviderId, normalizeProviderIdForAuth } from "../model-selection.js";
import { planRowAccounts } from "../providers/player-one-plan-in-use.js";
import { accountListsModel } from "../providers/router-account-lists.js";
import { readOperatorDisabledProviderIds, switchedOffRouterOf } from "../providers/switched-off.js";
import { getVirtualAccountAdapter } from "../providers/virtual-account-adapter.js";
import { isPoolFenceSeen, isRoutingStoreAvailable, warnRoutingDbDegraded } from "../routing/pool-fence-seen.js";
import {
  type AccountPool,
  DEFAULT_ACCOUNT_POOL_ID,
  isHardPoolFenceId,
  readAccountPool,
} from "../routing/pools-store.js";
import { awakeFirst, isAccountResting } from "./account-rest.js";
import {
  accountUseRefusal,
  isRouterConnectionAccount,
  routerConnectionCopiesServingModelInPool,
  routerPoolReachesAccountOutsideMembers,
  routerPoolReachesRefusedAccount,
} from "./account-use-refusal.js";
import {
  evaluateStoredCredentialEligibility,
  isManagedInfrastructureCredential,
  type AuthCredentialReasonCode,
} from "./credential-state.js";
import { isAbsentDirectSubscriptionProfile, mayCredentialExtensionServe } from "./extension-ready.js";
import { getActiveModelCooldown, isProfileModelInCooldown } from "./model-cooldowns.js";
import { namedAccountOff } from "./named-account-off.js";
import { reservedLast } from "./placement-strategy.js";
import { dedupeProfileIds, listProfilesForProvider } from "./provider-profiles.js";
import { type AccountUse, type OnlyWhenPickedRefusal, partitionRoutableProfiles } from "./routability.js";
import type { AuthProfileStore } from "./types.js";
import { clearExpiredCooldowns, isProfileInCooldown, resolveProfileUnusableUntil } from "./usage.js";
import {
  isProfileDisabledUpstream,
  isVirtualAccountCredential,
  virtualAccountServesModel,
} from "./virtual-account-fields.js";

export type AuthProfileEligibilityReasonCode =
  | AuthCredentialReasonCode
  | "profile_missing"
  | "provider_mismatch"
  | "mode_mismatch"
  | "extension_not_installed";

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
  const cred = params.store?.profiles?.[params.profileId];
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
  if (!mayCredentialExtensionServe(cred)) {
    return { eligible: false, reasonCode: "extension_not_installed" };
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
  /**
   * Hard payer-affinity allowlist (e.g. `@profileId` chain entries or migrated router pins).
   * Only profiles in this set may be returned: never widens to direct/other-router accounts,
   * `outside` accounts, or managed infrastructure fallbacks, while still honoring active pool
   * boundaries and pool/cooldown ordering within the allowed set.
   */
  allowedProfiles?: readonly string[];
  /** `allowedProfiles` is in the order to ask them, before the pool's own (`routing/route-accounts.ts`). */
  allowedInOrder?: boolean;
  /** Optional model id for per-account/per-model `modelCooldowns` and virtual-account `servedModels` filtering (D-1203). */
  modelId?: string;
  /** Optional active pool id for active-pool flat `accountOrder` ordering (D-1203). */
  poolId?: string;
  /** Optional clock override for deterministic cooldown checks. */
  now?: number;
  /**
   * What the turn choosing is (Use in Arc, T-1206): unattended, or work from outside. An account whose use switches
   * refuse it (`account-use.ts` `accountUseRefusal`, the one decider) leaves the order, named or pinned or not; an
   * account off in Arc leaves it for every turn.
   */
  turnContext?: AvailabilityContext;
  /** Exclude platform-managed infrastructure credentials (always enforced when `routableFor === "chat"`). */
  excludeManagedInfrastructure?: boolean;
  /**
   * Optional tier-2 classifier: healthy accounts returning true (e.g. a plan past its provider-declared `stopNewAt`)
   * are placed after open healthy accounts and ahead of cooled accounts. A healthy `preferredProfile` still comes first.
   */
  isPastPlanStop?: (profileId: string) => boolean;
  /**
   * Leave the account the owner keeps back (`auth.placement.reserve`) where the order has it: for the placer, which
   * says itself which session may take it (`placer.ts`). Everybody else gets it after the accounts that have room.
   */
  reservedInPlace?: boolean;
  /**
   * Keep the accounts behind a switched-off router, to tell "every account is behind it" from "there is none", or which
   * plan a chat goes back to once it is on. Never for a choice. A harness's own list (`listed`) keeps them too: its session is refused, not moved.
   */
  keepSwitchedOffRouters?: boolean;
};

/** The switched-off providers an order leaves a router's accounts out for; none where it keeps them. */
function switchedOffFor(params: AuthProfileOrderParams): ReadonlySet<string> {
  return params.listed || params.keepSwitchedOffRouters ? new Set() : readOperatorDisabledProviderIds();
}

/** Paused in its router, or behind a router the operator switched off: it answers no chat now. */
function stoppedByRouter(store: AuthProfileStore, profileId: string, switchedOff: ReadonlySet<string>): boolean {
  return (
    isProfileDisabledUpstream(store, profileId) ||
    (switchedOff.size > 0 && switchedOffRouterOf(store, profileId, switchedOff) !== undefined)
  );
}

/** True when a virtual account's parent router connection is currently in an unreachable hold (20 s backoff). */
export function isVirtualConnectionUnreachable(
  store: AuthProfileStore,
  profileId: string,
  now: number = Date.now(),
): { unreachable: boolean; until?: number } {
  const cred = store.profiles?.[profileId];
  if (!cred || !isVirtualAccountCredential(cred)) {
    return { unreachable: false };
  }
  const adapter = getVirtualAccountAdapter(cred.via.adapter);
  if (!adapter) {
    return { unreachable: !mayCredentialExtensionServe(cred) };
  }
  const health = adapter.connectionHealth(cred.via.connectionProfileId, now);
  if (!health.healthy && Number.isFinite(health.until) && health.until > now) {
    return { unreachable: true, until: health.until };
  }
  return { unreachable: false };
}

/** True when `profileId` is temporarily unavailable for `modelId` (account cooldown, per-model cooldown, or unreachable router). */
export function isProfileUnavailableForModel(
  store: AuthProfileStore,
  profileId: string,
  modelId?: string,
  now: number = Date.now(),
): boolean {
  if (isProfileInCooldown(store, profileId, now)) {
    return true;
  }
  if (modelId && isProfileModelInCooldown(store, profileId, modelId, now)) {
    return true;
  }
  return isVirtualConnectionUnreachable(store, profileId, now).unreachable;
}

function resolveProfileModelUnusableUntil(
  store: AuthProfileStore,
  profileId: string,
  modelId: string | undefined,
  now: number,
): number | undefined {
  const accountUntil = resolveProfileUnusableUntil(store.usageStats?.[profileId] ?? {});
  const modelUntil = modelId ? getActiveModelCooldown(store, profileId, modelId, now)?.until : undefined;
  const conn = isVirtualConnectionUnreachable(store, profileId, now);
  const candidates = [accountUntil, modelUntil, conn.unreachable ? conn.until : undefined].filter(
    (value): value is number => typeof value === "number" && Number.isFinite(value) && value > now,
  );
  return candidates.length > 0 ? Math.max(...candidates) : undefined;
}

/**
 * Whether an account can serve `modelId`: a router's synced account by what it serves, and an account of a per-key
 * router by its own last good list (`router-account-lists.ts`); an account with no list lets the model through.
 */
export function virtualProfileServesModel(
  store: AuthProfileStore,
  profileId: string,
  modelId: string | undefined,
): boolean {
  return (
    virtualAccountServesModel(store.profiles?.[profileId], modelId) && accountListsModel(profileId, modelId) !== false
  );
}

export function resolveAuthProfileOrder(params: AuthProfileOrderParams): string[] {
  return resolveAuthProfileOrderForUse(params).order;
}

function pinsAbsentDirectSubscription(params: {
  store: AuthProfileStore;
  providerAuthKey: string;
  named?: readonly string[];
  preferredProfile?: string;
}): boolean {
  const pinnedIds = [...(params.named ?? []), ...(params.preferredProfile ? [params.preferredProfile] : [])];
  return pinnedIds.some((id) => isAbsentDirectSubscriptionProfile(params.store.profiles?.[id], params.providerAuthKey));
}

function isDirectApiKeyProfile(store: AuthProfileStore, profileId: string): boolean {
  const cred = store.profiles?.[profileId];
  return Boolean(cred && !isVirtualAccountCredential(cred) && cred.type === "api_key");
}

/**
 * The account order, and whether an automatic use was refused because every account it could take is kept out of
 * the kind (`refused`), which the key pick words as the provider access seam's `kept-out`.
 */
export function resolveAuthProfileOrderForUse(params: AuthProfileOrderParams): {
  order: string[];
  refused?: true;
  /** Accounts of this provider kept out of automatic/fallback use ("only when you pick it"). */
  keptOut?: string[];
  /** Refused because "only when you pick it" is never a fallback (T-1207): what to say. */
  onlyWhenPicked?: OnlyWhenPickedRefusal;
  poolFenced?: true;
  /** True when `routing.db` was unavailable on a fenced install and Default resolved to an empty-list fence. */
  storeUnavailableFenced?: true;
} {
  const fenced = resolveFullAuthProfileOrderWithFence(params);
  const { poolFenced, storeUnavailableFenced } = fenced;
  // The account's use switches and router pause are the operator's last word: an account they refuse leaves the order,
  // a named pin included.
  const switchedOff = switchedOffFor(params);
  const full = fenced.order.filter(
    (profileId) =>
      !accountUseRefusal(params.store, profileId, params.turnContext) &&
      !stoppedByRouter(params.store, profileId, switchedOff),
  );
  const blockPaidApiSpillover = pinsAbsentDirectSubscription({
    store: params.store,
    providerAuthKey: normalizeProviderIdForAuth(params.provider),
    named: params.named,
    preferredProfile: params.preferredProfile,
  });
  const isKey = (id: string) => params.store?.profiles?.[id]?.type === "api_key";
  const order = params.apiKeyOnly ? full.filter(isKey) : full;
  if (!params.routableFor || order.length === 0) {
    return {
      order: firstAmongResting(params, order),
      ...(poolFenced ? { poolFenced: true as const } : {}),
      ...(storeUnavailableFenced ? { storeUnavailableFenced: true as const } : {}),
    };
  }
  const namedOff = params.named?.some((profileId) =>
    namedAccountOff({
      store: params.store,
      profileId,
      provider: params.provider,
      ...(params.modelId ? { modelId: params.modelId } : {}),
      ...(params.poolId ? { poolId: params.poolId } : {}),
      ...(params.turnContext ? { turnContext: params.turnContext } : {}),
      ...(params.now !== undefined ? { now: params.now } : {}),
    }),
  );
  const partition = partitionRoutableProfiles({
    store: params.store,
    provider: params.provider,
    kind: params.routableFor,
    ...(params.modelId ? { modelId: params.modelId } : {}),
    order,
    named: params.named,
    ...(namedOff ? { namedOff: true } : {}),
    outside:
      blockPaidApiSpillover ||
      params.allowedProfiles !== undefined ||
      params.listed !== undefined ||
      poolFenced ||
      storeUnavailableFenced ||
      isHardPoolFenceId(params.poolId) ||
      // A pool's list is the whole set, Default's too (D-1207): nothing outside it fills in.
      poolListApplies(params)
        ? []
        : usableAccountsOutside(params, full).filter(
            // One that doesn't serve the model can't answer for a named account.
            (profileId) => !namedOff || virtualProfileServesModel(params.store, profileId, params.modelId),
          ),
    ...(params.use ? { use: params.use } : {}),
    ...(params.apiKeyOnly ? { only: isKey } : {}),
    ...(fenced.poolMemberIds ? { visibleAccounts: fenced.poolMemberIds } : {}),
    ...(params.now !== undefined ? { now: params.now } : {}),
  });
  return {
    order: firstAmongResting(params, partition.routable),
    ...(partition.keptOut.length > 0 ? { keptOut: partition.keptOut.map((entry) => entry.profileId) } : {}),
    ...(partition.refused ? { refused: true as const } : {}),
    ...(partition.onlyWhenPicked ? { onlyWhenPicked: partition.onlyWhenPicked } : {}),
    ...(poolFenced ? { poolFenced: true as const } : {}),
    ...(storeUnavailableFenced ? { storeUnavailableFenced: true as const } : {}),
  };
}

/**
 * The provider's accounts a stored order leaves out that could serve now, as the order would have held them: eligible
 * by the same check (the credential, the config's provider and mode), never one the operator switched off, and those
 * not cooling down first. The partition takes the routable ones only when nothing in the order may serve the kind.
 */
/** Whether the order comes from a pool's list (any pool once one exists), not from the pre-pool legacy order. */
function poolListApplies(params: AuthProfileOrderParams): boolean {
  if (params.listed) {
    return false;
  }
  try {
    return readAccountPool(params.poolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID) !== undefined;
  } catch {
    return true;
  }
}

function usableAccountsOutside(params: AuthProfileOrderParams, full: readonly string[]): string[] {
  const now = params.now ?? Date.now();
  const listed = new Set(full);
  const excludeManaged = params.excludeManagedInfrastructure === true || params.routableFor === "chat";
  const switchedOff = switchedOffFor(params);
  const usable = listProfilesForProvider(params.store, params.provider).filter(
    (profileId) =>
      !listed.has(profileId) &&
      !(
        excludeManaged &&
        params.store.profiles?.[profileId] &&
        isManagedInfrastructureCredential(params.store.profiles[profileId])
      ) &&
      !isOperatorDisableActive(params.store.operatorDisabled?.[profileId], now) &&
      !accountUseRefusal(params.store, profileId, params.turnContext) &&
      !stoppedByRouter(params.store, profileId, switchedOff) &&
      resolveAuthProfileEligibility({
        cfg: params.cfg,
        store: params.store,
        provider: normalizeProviderIdForAuth(params.provider),
        profileId,
        now,
      }).eligible,
  );
  return [
    ...awakeFirst(
      usable.filter((profileId) => !isProfileUnavailableForModel(params.store, profileId, params.modelId, now)),
      params.modelId,
      now,
    ),
    ...usable.filter((profileId) => isProfileUnavailableForModel(params.store, profileId, params.modelId, now)),
  ];
}

function resolveFullAuthProfileOrderWithFence(params: AuthProfileOrderParams): {
  order: string[];
  poolFenced: boolean;
  storeUnavailableFenced?: boolean;
  poolMemberIds?: ReadonlySet<string>;
} {
  const { cfg, store, provider, preferredProfile } = params;
  if (!store || typeof store !== "object") {
    return { order: [], poolFenced: isHardPoolFenceId(params.poolId) };
  }
  const providerKey = normalizeProviderId(provider);
  const providerAuthKey = normalizeProviderIdForAuth(provider);
  const now = params.now ?? Date.now();

  // Clear any cooldowns that have expired since the last check so profiles
  // get a fresh error count and are not immediately re-penalized on the
  // next transient failure. See #3604.
  clearExpiredCooldowns(store, now);
  const allowedList =
    params.allowedProfiles !== undefined
      ? dedupeProfileIds(params.allowedProfiles.map((id) => id.trim()).filter(Boolean))
      : undefined;
  const allowedSet = allowedList !== undefined ? new Set(allowedList) : undefined;
  if (allowedList !== undefined && allowedList.length === 0) {
    return { order: [], poolFenced: isHardPoolFenceId(params.poolId) };
  }
  const requestedPoolId = params.poolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID;
  const isNonDefaultPool = isHardPoolFenceId(requestedPoolId);
  const poolInfo:
    | {
        order: string[];
        hardFence: boolean;
        storeUnavailableFenced?: boolean;
        memberIds?: ReadonlySet<string>;
        redirectedViaIds?: ReadonlySet<string>;
      }
    | undefined = (() => {
    if (params.listed) {
      return undefined;
    }
    let pool: AccountPool | undefined;
    try {
      pool = readAccountPool(requestedPoolId);
    } catch {
      if (isNonDefaultPool) {
        return { order: [], hardFence: true, memberIds: new Set<string>() };
      }
      if (isPoolFenceSeen()) {
        return { order: [], hardFence: false, storeUnavailableFenced: true, memberIds: new Set<string>() };
      }
      warnRoutingDbDegraded();
      return undefined;
    }
    if (!pool) {
      if (isNonDefaultPool) {
        return { order: [], hardFence: true, memberIds: new Set<string>() };
      }
      if (!isRoutingStoreAvailable()) {
        if (isPoolFenceSeen()) {
          return { order: [], hardFence: false, storeUnavailableFenced: true, memberIds: new Set<string>() };
        }
        warnRoutingDbDegraded();
      }
      return undefined;
    }
    // Only apply per-pool capability switches when the caller explicitly names the kind:
    // no-kind callers (usage reads, discovery, labels) must not be blanked when chat is off in Default Pool.
    if (params.routableFor && pool.disabledKinds?.[params.routableFor] === true) {
      return { order: [], hardFence: true, memberIds: new Set(pool.accountOrder) };
    }
    const poolMemberSet = new Set(pool.accountOrder);
    const routerConnections: string[] = [];
    for (const [id, cred] of Object.entries(store.profiles ?? {})) {
      if (
        cred &&
        normalizeProviderIdForAuth(cred.provider) === providerAuthKey &&
        isRouterConnectionAccount(store, id)
      ) {
        routerConnections.push(id);
      }
    }
    const routerConnectionSet = new Set(routerConnections);
    const inPool = pool.accountOrder.filter((id) => {
      const cred = store.profiles?.[id];
      if (!cred || normalizeProviderIdForAuth(cred.provider) !== providerAuthKey) {
        return false;
      }
      // Once synced accounts exist behind a router connection (D-1203 §6), the plain connection is never kept
      // via stale pool membership rows; explicit `<router>/<model>` turns are resolved below.
      if (routerConnectionSet.has(id)) {
        return false;
      }
      return true;
    });
    // D-1203 §6: once individual accounts sync behind a router, its plain connection is NEVER admitted in
    // automatic order or failover. Only the operator's own `<router>/<model>` pick (`use === "on-purpose"`, which
    // callers set only for that pick; an account named on the row is not enough) may resolve it:
    // - If any synced account behind that router in this pool serves `modelId`, route through those via
    //   accounts in pool order instead of the plain connection.
    // - Only when NO synced account behind that router in this pool serves `modelId` — and every copy behind
    //   the router belongs to this pool and is allowed for this turn — admit the plain connection.
    // A side call of another kind (an image an agent names, say) is never the operator's pick of a chat model.
    const operatorPickedModel =
      Boolean(params.modelId?.trim()) && params.use === "on-purpose" && (params.routableFor ?? "chat") === "chat";
    const inPoolSet = new Set(inPool);
    const redirectedViaIds = new Set<string>();
    for (const connId of routerConnections) {
      if (!operatorPickedModel) {
        continue;
      }
      // A copy whose own key's model list leaves the model out does not serve it (`virtualProfileServesModel`).
      const servingCopies = routerConnectionCopiesServingModelInPool(
        store,
        connId,
        pool.accountOrder,
        params.modelId,
      ).filter((copyId) => accountListsModel(copyId, params.modelId) !== false);
      if (servingCopies.length > 0) {
        for (const copyId of servingCopies) {
          if (!inPoolSet.has(copyId)) {
            inPool.push(copyId);
            inPoolSet.add(copyId);
            redirectedViaIds.add(copyId);
          }
        }
        continue;
      }
      if (
        !routerPoolReachesRefusedAccount(store, connId, params.turnContext) &&
        !routerPoolReachesAccountOutsideMembers(store, connId, poolMemberSet)
      ) {
        if (!inPoolSet.has(connId)) {
          inPool.push(connId);
          inPoolSet.add(connId);
        }
      }
    }
    // Every pool, Default included, offers only its own accounts (D-1207: Default is an ordinary pool; D-1205: no
    // isDefault bypass): any `allowedProfiles` / affinity list is intersected with `inPool`, never unioned. Only the
    // payer fallback policy differs: when `allowedProfiles` is omitted, Default is no hard fence (`isHardPoolFenceId`).
    // Uses other than chat keep the managed-infrastructure keys, and a provider with no stored profile may run on a
    // source that needs none (a local server, the host's own cloud login). Neither reaches a stored account outside
    // its list, and an API key in the environment is never a fallback.
    // Player One Voice is included in every pool: it only transcribes, on the installation's own `GROQ_API_KEY` (the
    // platform's on a hosted one, the owner's where they set it), so a named pool offers it too, unless that pool has
    // transcription switched off. No other managed key joins a named pool.
    const includedVoice =
      isNonDefaultPool && providerAuthKey === PLAYER_ONE_VOICE_PROVIDER_ID && pool.disabledKinds?.transcription !== true
        ? listProfilesForProvider(store, provider).filter((id) => isManagedInfrastructureCredential(store.profiles[id]))
        : [];
    return {
      order: [...inPool, ...includedVoice],
      hardFence: isNonDefaultPool,
      memberIds: poolMemberSet,
      ...(redirectedViaIds.size > 0 ? { redirectedViaIds } : {}),
    };
  })();
  const hardPoolFence = poolInfo?.hardFence === true;
  const storeUnavailableFenced = poolInfo?.storeUnavailableFenced === true;
  const poolMemberIds = poolInfo?.memberIds;
  const redirectedViaIds = poolInfo?.redirectedViaIds;
  const poolOrderForProvider = poolInfo?.order;
  const storedOrder = findNormalizedProviderValue(store.order, providerKey);
  const configuredOrder = findNormalizedProviderValue(cfg?.auth?.order, providerKey);
  const explicitOrder = params.listed
    ? [...params.listed]
    : poolOrderForProvider !== undefined
      ? allowedSet !== undefined
        ? params.allowedInOrder
          ? allowedList!.filter((id) => poolOrderForProvider.includes(id))
          : poolOrderForProvider.filter((id) => allowedSet.has(id))
        : poolOrderForProvider
      : allowedList !== undefined
        ? dedupeProfileIds([
            ...(storedOrder ?? configuredOrder ?? []).filter((id) => allowedSet!.has(id)),
            ...allowedList,
          ])
        : (storedOrder ?? configuredOrder);
  const explicitProfiles = cfg?.auth?.profiles
    ? Object.entries(cfg.auth.profiles)
        .filter(([, profile]) => normalizeProviderIdForAuth(profile.provider) === providerAuthKey)
        .map(([profileId]) => profileId)
    : [];
  const excludeManaged = params.excludeManagedInfrastructure === true || params.routableFor === "chat";
  const managedInfrastructureFallbacks = excludeManaged
    ? []
    : listProfilesForProvider(store, provider).filter((profileId) => {
        const cred = store.profiles[profileId];
        return Boolean(cred) && isManagedInfrastructureCredential(cred);
      });
  // Managed infrastructure credentials used to sit behind the profile set as
  // an ENV fallback. Keep that availability contract even when an operator has
  // an explicit profile list, while preserving their chosen profiles first.
  const hasExplicitProfileSet = Boolean(explicitOrder) || explicitProfiles.length > 0;
  const baseOrder = params.listed
    ? dedupeProfileIds([...params.listed])
    : hardPoolFence || allowedList !== undefined
      ? dedupeProfileIds(explicitOrder ?? [])
      : hasExplicitProfileSet
        ? dedupeProfileIds([...(explicitOrder ?? explicitProfiles), ...managedInfrastructureFallbacks])
        : listProfilesForProvider(store, provider);
  if (baseOrder.length === 0) {
    return {
      order: [],
      poolFenced: hardPoolFence,
      ...(storeUnavailableFenced ? { storeUnavailableFenced: true } : {}),
      ...(poolMemberIds ? { poolMemberIds } : {}),
    };
  }

  const isValidProfile = (profileId: string): boolean => {
    const cred = store.profiles?.[profileId];
    const effectiveProvider =
      redirectedViaIds?.has(profileId) && cred ? normalizeProviderIdForAuth(cred.provider) : providerAuthKey;
    return resolveAuthProfileEligibility({
      cfg,
      store,
      provider: effectiveProvider,
      profileId,
      now,
    }).eligible;
  };
  let filtered = baseOrder.filter(isValidProfile);

  // Repair config/store profile-id drift from older setup flows:
  // if configured profile ids no longer exist in auth-profiles.json, scan the
  // provider's stored credentials and use any valid entries.
  const allBaseProfilesMissing = baseOrder.every((profileId) => !store.profiles?.[profileId]);
  if (
    !params.listed &&
    !hardPoolFence &&
    // Never inside a pool: a pool's list is the whole set (D-1207), so this repair must not pull in its other accounts.
    poolOrderForProvider === undefined &&
    allowedList === undefined &&
    filtered.length === 0 &&
    explicitProfiles.length > 0 &&
    allBaseProfilesMissing
  ) {
    const storeProfiles = listProfilesForProvider(store, provider);
    filtered = storeProfiles.filter(isValidProfile);
  }
  if (allowedSet) {
    filtered = filtered.filter((id) => allowedSet.has(id));
  }
  if (excludeManaged) {
    filtered = filtered.filter((id) => {
      const cred = store.profiles?.[id];
      return !cred || !isManagedInfrastructureCredential(cred);
    });
  }
  if (
    pinsAbsentDirectSubscription({
      store,
      providerAuthKey,
      named: params.named,
      preferredProfile,
    })
  ) {
    filtered = filtered.filter((id) => !isDirectApiKeyProfile(store, id));
  }

  // While a plan's model is offered, only that plan's account serves Player One Provider: the plan row sends its
  // real model id, which another plan's key may not hold (trust review of #782, P3-1), and is priced at $0, which an
  // operator's own key of the provider is not. Every other account of the provider leaves the order.
  const modelServed = params.modelId
    ? filtered.filter(
        (profileId) => redirectedViaIds?.has(profileId) || virtualProfileServesModel(store, profileId, params.modelId),
      )
    : filtered;
  const deduped = planRowAccounts(provider, dedupeProfileIds(modelServed));

  // An account the owner keeps back is asked once the others that chat may use have no room, unless the call names it.
  // A list that says whom to ask in turn has its own place for it (`routing/route-accounts.ts`), and a harness's list is
  // put in order by its walk (`gateway/protocol-proxy-account-walk.ts`).
  const keptBackLast = (ids: string[]): string[] =>
    params.routableFor === "chat" && !params.listed && !params.allowedInOrder && !params.reservedInPlace
      ? reservedLast(ids, cfg, { ...(params.poolId ? { poolId: params.poolId } : {}), named: params.named })
      : ids;

  // If user specified explicit order (pool accountOrder, store override or config), respect it
  // exactly, but still apply cooldown sorting (account cooldown, per-model cooldown, or unreachable router)
  // to avoid repeatedly selecting known-bad/rate-limited accounts as the first candidate.
  if (explicitOrder && explicitOrder.length > 0) {
    const available: string[] = [];
    const pastPlanStop: string[] = [];
    const inCooldown: Array<{ profileId: string; cooldownUntil: number }> = [];

    for (const profileId of deduped) {
      if (isProfileUnavailableForModel(store, profileId, params.modelId, now)) {
        const cooldownUntil = resolveProfileModelUnusableUntil(store, profileId, params.modelId, now) ?? now;
        inCooldown.push({ profileId, cooldownUntil });
      } else if (params.isPastPlanStop?.(profileId)) {
        pastPlanStop.push(profileId);
      } else {
        available.push(profileId);
      }
    }

    const cooldownSorted = inCooldown
      .toSorted((a, b) => a.cooldownUntil - b.cooldownUntil)
      .map((entry) => entry.profileId);

    const ordered = [
      ...awakeFirst([...keptBackLast(available), ...pastPlanStop], params.modelId, now),
      ...cooldownSorted,
    ];

    // Still put preferredProfile first if specified -- but only when it is NOT
    // itself in cooldown, so a stale preference can never outrank a healthy
    // account. (A cooled preference stays in its cooldown-sorted position.)
    if (
      preferredProfile &&
      ordered.includes(preferredProfile) &&
      !isProfileUnavailableForModel(store, preferredProfile, params.modelId, now) &&
      !restsWhileFirstIsAwake(preferredProfile, ordered, params.modelId, now)
    ) {
      return {
        order: [preferredProfile, ...ordered.filter((e) => e !== preferredProfile)],
        poolFenced: hardPoolFence,
        ...(storeUnavailableFenced ? { storeUnavailableFenced: true } : {}),
        ...(poolMemberIds ? { poolMemberIds } : {}),
      };
    }
    return {
      order: ordered,
      poolFenced: hardPoolFence,
      ...(storeUnavailableFenced ? { storeUnavailableFenced: true } : {}),
      ...(poolMemberIds ? { poolMemberIds } : {}),
    };
  }

  // Otherwise, use round-robin: sort by lastUsed (oldest first)
  // preferredProfile goes first if specified (for explicit user choice)
  // lastGood is NOT prioritized - that would defeat round-robin
  const sorted = orderProfilesByMode(deduped, store, params.modelId, now, params.isPastPlanStop, keptBackLast);

  // Only front-load an explicit preference that is not itself cooled, so a
  // cooled pin cannot outrank a healthy account (it keeps its cooldown-sorted
  // place in `sorted`).
  if (
    preferredProfile &&
    sorted.includes(preferredProfile) &&
    !isProfileUnavailableForModel(store, preferredProfile, params.modelId, now) &&
    !restsWhileFirstIsAwake(preferredProfile, sorted, params.modelId, now)
  ) {
    return {
      order: [preferredProfile, ...sorted.filter((e) => e !== preferredProfile)],
      poolFenced: hardPoolFence,
      ...(storeUnavailableFenced ? { storeUnavailableFenced: true } : {}),
      ...(poolMemberIds ? { poolMemberIds } : {}),
    };
  }

  return {
    order: sorted,
    poolFenced: hardPoolFence,
    ...(storeUnavailableFenced ? { storeUnavailableFenced: true } : {}),
    ...(poolMemberIds ? { poolMemberIds } : {}),
  };
}

/** A preferred account its router rests is not put back in front of one that can answer (`account-rest.ts`). */
function restsWhileFirstIsAwake(
  preferred: string,
  ordered: readonly string[],
  modelId: string | undefined,
  now: number,
): boolean {
  const first = ordered[0];
  return first !== undefined && isAccountResting(preferred, modelId, now) && !isAccountResting(first, modelId, now);
}

/**
 * A resting preferred account goes first when every account ahead of it rests too. Asked of the finished order, since
 * the account that kept it from the front (`restsWhileFirstIsAwake`) may have been left out of it since.
 */
function firstAmongResting(params: AuthProfileOrderParams, order: string[]): string[] {
  const { preferredProfile: preferred, modelId } = params;
  const at = preferred ? order.indexOf(preferred) : -1;
  if (!preferred || at < 1) {
    return order;
  }
  const now = params.now ?? Date.now();
  const allRest = order.slice(0, at + 1).every((id) => isAccountResting(id, modelId, now));
  return allRest && !isProfileUnavailableForModel(params.store, preferred, modelId, now)
    ? [preferred, ...order.filter((id) => id !== preferred)]
    : order;
}

function orderProfilesByMode(
  order: string[],
  store: AuthProfileStore,
  modelId: string | undefined,
  now: number,
  isPastPlanStop: ((profileId: string) => boolean) | undefined,
  keptBackLast: (ids: string[]) => string[],
): string[] {
  // Partition into open healthy, past-plan-stop healthy, and in-cooldown
  const available: string[] = [];
  const pastPlanStop: string[] = [];
  const inCooldown: string[] = [];

  for (const profileId of order) {
    if (isProfileUnavailableForModel(store, profileId, modelId, now)) {
      inCooldown.push(profileId);
    } else if (isPastPlanStop?.(profileId)) {
      pastPlanStop.push(profileId);
    } else {
      available.push(profileId);
    }
  }

  // Sort healthy profiles by type preference, then by lastUsed (oldest first = round-robin within type)
  const sortHealthy = (ids: string[]) =>
    ids
      .map((profileId) => {
        const type = store.profiles?.[profileId]?.type;
        const managedInfrastructure = store.profiles?.[profileId]?.metadata?.vaultManaged?.startsWith(
          "managed-infrastructure-",
        )
          ? 1
          : 0;
        const typeScore = type === "oauth" ? 0 : type === "token" ? 1 : type === "api_key" ? 2 : 3;
        const lastUsed = store.usageStats?.[profileId]?.lastUsed ?? 0;
        return { profileId, managedInfrastructure, typeScore, lastUsed };
      })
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

  // Infrastructure credentials are gateway-managed fallbacks, matching their
  // former ENV precedence after operator-owned profiles. Other profiles retain
  // the normal type preference and round-robin order.
  const sorted = keptBackLast(sortHealthy(available));
  const sortedPastPlanStop = sortHealthy(pastPlanStop);

  // Append cooldown profiles at the end (sorted by cooldown expiry, soonest first)
  const cooldownSorted = inCooldown
    .map((profileId) => ({
      profileId,
      cooldownUntil: resolveProfileModelUnusableUntil(store, profileId, modelId, now) ?? now,
    }))
    .toSorted((a, b) => a.cooldownUntil - b.cooldownUntil)
    .map((entry) => entry.profileId);

  return [...awakeFirst([...sorted, ...sortedPastPlanStop], modelId, now), ...cooldownSorted];
}

/** Why an account is kept out when a caller asks for an account that may be used right now. */
export type AccountUnusableNowReason =
  | "not_used_in_arc"
  | "paused_in_router"
  | "turned_off"
  | "suspended"
  | "cooling_down";

/**
 * Why `profileId` may not lend its key right now, or undefined when it may. Covers every account-wide stop: off in Arc,
 * paused in its router (`disabled_upstream`), turned off by the operator, vendor-suspended, or in an account-wide
 * cooldown/disable window. An account cooling on one model only (`modelCooldowns`) still may: the account-wide verdict
 * (`isProfileInCooldown`) never reads per-model windows, and the call that names its model applies those itself.
 */
export function accountUnusableNowReason(
  store: AuthProfileStore,
  profileId: string,
  now: number = Date.now(),
): AccountUnusableNowReason | undefined {
  if (accountUseRefusal(store, profileId) === "not_used_in_arc") {
    return "not_used_in_arc";
  }
  if (isProfileDisabledUpstream(store, profileId)) {
    return "paused_in_router";
  }
  if (isOperatorDisableActive(store.operatorDisabled?.[profileId], now)) {
    return "turned_off";
  }
  const stats = store.usageStats?.[profileId];
  if (
    stats?.disabledReason === "suspended" &&
    typeof stats.disabledUntil === "number" &&
    Number.isFinite(stats.disabledUntil) &&
    now < stats.disabledUntil
  ) {
    return "suspended";
  }
  if (isProfileInCooldown(store, profileId, now)) {
    return "cooling_down";
  }
  return undefined;
}

/**
 * A provider's accounts in account order (`resolveAuthProfileOrder`), keeping only those usable now
 * (`accountUnusableNowReason === undefined`). Shared by pi's credential map (`pi-auth-credentials.ts`) and provider
 * catalogue/discovery first-key shortcuts (`models-config.providers.ts`, `github-copilot`, `cloudflare-ai-gateway`).
 *
 * When `ignorePoolFence` is true (shared catalogue/discovery registration across all pools), builds `listed` from
 * `store.order`, `cfg.auth.order` and `listProfilesForProvider` so keys added under named pools and router connections
 * still resolve in account order without widening pool-fenced turn routing.
 */
export function resolveUsableAuthProfileOrder(params: {
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  ignorePoolFence?: boolean;
  now?: number;
}): string[] {
  const now = params.now ?? Date.now();
  let listed: string[] | undefined;
  if (params.ignorePoolFence) {
    const providerKey = normalizeProviderId(params.provider);
    const storedOrder = findNormalizedProviderValue(params.store.order, providerKey) ?? [];
    const configuredOrder = findNormalizedProviderValue(params.cfg?.auth?.order, providerKey) ?? [];
    listed = dedupeProfileIds([
      ...storedOrder,
      ...configuredOrder,
      ...listProfilesForProvider(params.store, params.provider),
    ]);
  }
  const order = resolveAuthProfileOrder({
    cfg: params.cfg,
    store: params.store,
    provider: params.provider,
    ...(listed ? { listed } : {}),
    now,
  });
  return order.filter((profileId) => accountUnusableNowReason(params.store, profileId, now) === undefined);
}
