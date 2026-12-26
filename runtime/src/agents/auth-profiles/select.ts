import type { RoutableKind } from "../../canon/account-routability.js";
import type { AvailabilityContext } from "../../canon/availability-verdict.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import { hasTerminalOAuthRefreshEvidence } from "../../canon/availability.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { normalizeProviderIdForAuth } from "../model-selection.js";
import {
  isNamedAccountPinSource,
  removedDirectAccountRecordIfSingleStore,
} from "../routing/removed-account-refusal.js";
import { awakeOrAll } from "./account-rest.js";
import { isAbsentDirectSubscriptionProfile } from "./extension-ready.js";
import { isProfileUnavailableForModel, resolveAuthProfileOrder } from "./order.js";
import type { AccountUse } from "./routability.js";
import type { AuthProfileStore } from "./types.js";

/**
 * Where the preferred account came from. A `"user"` preference is an explicit
 * pin (e.g. `/model`); an `"auto"` preference is the rotation's own sticky
 * choice. Neither is a hard lock -- both YIELD to cooldown (operator decision:
 * a pinned-but-cooled account rotates to a healthy sibling and recovers when its
 * cooldown expires).
 */
export type AccountPreferenceSource = "user" | "auto";

export interface AccountSelection {
  /** The chosen account, or `undefined` when the provider has no eligible profiles. */
  profileId: string | undefined;
  /**
   * True when every eligible (non-excluded) account is in cooldown. The caller
   * decides what to do: probe the chosen account (`isProbe`) or fail over to
   * another model.
   */
  allInCooldown: boolean;
  /**
   * True only when `allInCooldown` AND the caller allowed a last-resort probe:
   * `profileId` is a cooled account returned deliberately as a single best-effort
   * attempt rather than hard-failing. Never set unless `allowCooldownProbe`.
   */
  isProbe: boolean;
  /**
   * Set to the preferred account when a `"user"` pin was passed over because it
   * was cooled and a healthy sibling was used instead. Drives the rotate notice.
   * Only ever set for a `"user"` preference, never `"auto"`.
   */
  yieldedFromPin?: string;
  /**
   * The full cooldown-aware candidate order this decision was taken from
   * (available first, cooled last), minus any excluded accounts.
   */
  order: string[];
}

export interface SelectAuthProfileParams {
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  /**
   * The session/user preferred account. A PREFERENCE that yields to cooldown,
   * never a hard lock.
   */
  preferredProfile?: string;
  /** Where `preferredProfile` came from. Defaults to `"auto"`. */
  preferredSource?: AccountPreferenceSource;
  /**
   * Accounts already tried this run, excluded from selection (rotation). The
   * selector picks the next eligible account not in this set.
   */
  exclude?: ReadonlySet<string>;
  /**
   * When every eligible account is cooled, allow returning ONE cooled account as
   * a best-effort probe (`isProbe`) instead of signalling hard failure. The
   * caller is responsible for the reason-gating + once-per-run throttle (see
   * `failover-policy.ts`); this flag is the already-gated verdict.
   */
  allowCooldownProbe?: boolean;
  /**
   * The kind of use that is choosing by itself (chat). An account that is not
   * routable for it is never selected, unless it is the user's own pin
   * (`preferredSource: "user"`), which is a choice on purpose. Unset for every
   * caller that is not a chat turn, which reads every account as before.
   */
  routableFor?: RoutableKind;
  /** A coding harness's own list: the only accounts to choose among, in its order (`AuthProfileOrderParams.listed`). */
  listed?: readonly string[];
  /** Hard payer-affinity allowlist (`AuthProfileOrderParams.allowedProfiles`). */
  allowedProfiles?: readonly string[];
  /** `AuthProfileOrderParams.allowedInOrder`: the next in that order takes over, whatever `chooseMove` would say. */
  allowedInOrder?: boolean;
  /**
   * Where a session goes when it must leave its preferred account (account placement, part 6): given the healthy
   * accounts left, in order, it returns the one to take (the placer, counting recent placements), so the sessions one
   * account's limit moves spread out instead of all taking the first. Asked only when a preference was passed over;
   * an answer outside `available` is ignored.
   */
  chooseMove?: (available: readonly string[]) => string | undefined;
  /** Optional model id for per-model cooldown and virtual-account servedModels filtering (D-1203). */
  modelId?: string;
  /**
   * The model the call is for, for a caller that leaves `modelId` out and checks the model itself: read only for an
   * account its router rests (`account-rest.ts`). Defaults to `modelId`.
   */
  restingModelId?: string;
  /** Optional active pool id for active-pool flat `accountOrder` ordering (D-1203). */
  poolId?: string;
  /**
   * Optional classifier for accounts past their plan's own early stop (`PlacementProfile.stopNewAt`, e.g. via
   * `planOwnStopMatcher`). Healthy accounts returning true are tried only after all open healthy accounts are
   * exhausted (tier 2), while a healthy `preferredProfile` is still honoured first.
   */
  isPastPlanStop?: (profileId: string) => boolean;
  /** The turn that is choosing (`AuthProfileOrderParams.turnContext`): an account switched off for it is never chosen. */
  turnContext?: AvailabilityContext;
  /** Who chose the provider (`AuthProfileOrderParams.use`), forwarded to `resolveAuthProfileOrder`. */
  use?: AccountUse;
  now?: number;
}

/**
 * THE single cooldown-aware account selector. Every place that chooses which
 * auth profile (account) of a provider to dispatch on funnels through here:
 * the runner's initial pick + in-run rotation, the session sticky-pin resolver,
 * and the model-fallback availability gate. Centralising it means the cooldown
 * rule -- and the "pin is a preference, not a bypass" rule -- live in exactly
 * one place instead of being re-implemented (and drifting) per caller.
 *
 * Pure: reads the in-memory store, returns a decision, performs no I/O and reads
 * no wall clock beyond the injectable `now`. (`resolveAuthProfileOrder` clears
 * expired cooldowns on the store as a benign, idempotent side effect.)
 */
export function selectAuthProfile(params: SelectAuthProfileParams): AccountSelection {
  const {
    cfg,
    store,
    provider,
    preferredProfile,
    preferredSource = "auto",
    exclude,
    allowCooldownProbe = false,
    routableFor,
    listed,
    allowedProfiles,
    chooseMove,
    modelId,
    restingModelId = modelId,
    poolId,
    isPastPlanStop,
    turnContext,
    use,
    now,
  } = params;
  const ts = now ?? Date.now();
  const checkPastPlanStop = isPastPlanStop
    ? (() => {
        const cache = new Map<string, boolean>();
        return (profileId: string): boolean => {
          const cached = cache.get(profileId);
          if (cached !== undefined) {
            return cached;
          }
          const result = isPastPlanStop(profileId);
          cache.set(profileId, result);
          return result;
        };
      })()
    : undefined;

  if (
    preferredProfile &&
    !exclude?.has(preferredProfile) &&
    (allowedProfiles === undefined || allowedProfiles.includes(preferredProfile)) &&
    isAbsentDirectSubscriptionProfile(store.profiles?.[preferredProfile], normalizeProviderIdForAuth(provider))
  ) {
    return { profileId: undefined, allInCooldown: false, isProbe: false, order: [] };
  }
  if (
    preferredProfile &&
    isNamedAccountPinSource(preferredSource) &&
    !exclude?.has(preferredProfile) &&
    (allowedProfiles === undefined || allowedProfiles.includes(preferredProfile)) &&
    !store.profiles?.[preferredProfile] &&
    removedDirectAccountRecordIfSingleStore(preferredProfile, (id) => Boolean(store.profiles?.[id]))
  ) {
    return { profileId: undefined, allInCooldown: false, isProbe: false, order: [] };
  }

  // Cooldown-aware order: available accounts first, cooled ones last. We do NOT
  // pass `preferredProfile` to the ordering primitive -- preference is applied
  // here, cooldown-aware, so a cooled pin can never jump ahead of a healthy
  // account (closes the order.ts preferred-to-front leak for this path).
  const fullOrder = resolveAuthProfileOrder({
    cfg,
    store,
    provider,
    now: ts,
    ...(checkPastPlanStop ? { isPastPlanStop: checkPastPlanStop } : {}),
    ...(listed ? { listed } : {}),
    ...(allowedProfiles !== undefined ? { allowedProfiles } : {}),
    ...(params.allowedInOrder ? { allowedInOrder: true } : {}),
    ...(modelId ? { modelId } : {}),
    ...(poolId ? { poolId } : {}),
    ...(turnContext ? { turnContext } : {}),
    ...(use ? { use } : {}),
    ...(routableFor
      ? { routableFor, ...(preferredProfile && preferredSource === "user" ? { named: [preferredProfile] } : {}) }
      : {}),
  });
  const order = exclude && exclude.size > 0 ? fullOrder.filter((id) => !exclude.has(id)) : fullOrder;

  if (order.length === 0) {
    return { profileId: undefined, allInCooldown: false, isProbe: false, order };
  }

  // An account its router rests after a provider overload is passed over like a cooled one, but only while another
  // here can answer: these are the call's own accounts, so passing one over never widens who may serve or pay.
  const available = awakeOrAll(
    order.filter((id) => !isProfileUnavailableForModel(store, id, modelId, ts)),
    restingModelId,
    ts,
  );
  const preferredEligible = Boolean(preferredProfile && order.includes(preferredProfile));

  // 1. Preferred account is healthy -> honour the preference.
  if (preferredEligible && available.includes(preferredProfile as string)) {
    return { profileId: preferredProfile, allInCooldown: false, isProbe: false, order };
  }

  // 2. A healthy account exists -> prefer open tier-1 accounts ahead of accounts past their plan's own stop (tier 2),
  //    falling back to tier 2 only when no open healthy account remains. If we passed over a cooled USER pin to get
  //    here, record the yield so the runner can surface a notice.
  if (available.length > 0) {
    const openAvailable = checkPastPlanStop ? available.filter((id) => !checkPastPlanStop(id)) : available;
    const pool = openAvailable.length > 0 ? openAvailable : available;
    const moved = preferredProfile && chooseMove && !params.allowedInOrder ? chooseMove(pool) : undefined;
    const chosen = moved && pool.includes(moved) ? moved : pool[0];
    const yieldedFromPin =
      preferredEligible && preferredSource === "user" && preferredProfile !== chosen ? preferredProfile : undefined;
    return { profileId: chosen, allInCooldown: false, isProbe: false, yieldedFromPin, order };
  }

  // 3. Every eligible account is cooled. Prefer the pinned one as the probe
  //    target so a best-effort attempt stays on the user's choice — but an
  //    operator-DISABLED account is never an automatic probe target: probing
  //    exists to heal transient state, and it cannot heal operator intent
  //    (canon availability, ruling 19). The operator's own explicit Test
  //    takes the isolated-probe path and is unaffected.
  // ...nor is a terminal-dead chain (ruling 27): probing heals transient state,
  // and a known-dead refresh chain heals only by reconnect.
  const probeEligible = order.filter(
    (id) =>
      !isOperatorDisableActive(store.operatorDisabled?.[id], ts) &&
      !hasTerminalOAuthRefreshEvidence(store.usageStats?.[id]?.oauthRefreshFailure),
  );
  if (probeEligible.length === 0) {
    return { profileId: undefined, allInCooldown: true, isProbe: false, order };
  }
  const probeTarget =
    preferredEligible && probeEligible.includes(preferredProfile as string)
      ? (preferredProfile as string)
      : probeEligible[0];
  return {
    profileId: probeTarget,
    allInCooldown: true,
    isProbe: allowCooldownProbe,
    order,
  };
}
