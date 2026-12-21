/**
 * Live check for whether an account is past its provider-declared early plan stop (`PlacementProfile.stopNewAt`,
 * e.g. Claude Pro at 75%) on a current held usage reading (`placement-reading.ts`).
 *
 * Zero network I/O: reads only the coordinator's already-held in-memory snapshot. When no fresh reading exists,
 * returns false immediately without consulting provider plugins.
 */

import { normalizePlacementStopPercentLeft } from "../../canon/placement-stop.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { readProviderPlacementProfileWithPlugin } from "../../plugins/provider-runtime.js";
import { readStoredAccounts } from "./accounts.js";
import { heldReadingOf, type PlacementReading } from "./placement-reading.js";
import { isPastPlanOwnStop, type PlacementProfile } from "./placer.js";
import type { AuthProfileStore } from "./types.js";

export type PlanOwnStopDeps = {
  usageOf?: (profileId: string, now: number) => PlacementReading | undefined;
  profileOf?: (params: {
    provider: string;
    profileId: string;
    store: AuthProfileStore;
  }) => PlacementProfile | undefined;
};

export function isProfilePastPlanOwnStop(params: {
  store: AuthProfileStore;
  provider: string;
  profileId: string;
  cfg?: PlayerOneConfig;
  now: number;
  deps?: PlanOwnStopDeps;
}): boolean {
  const { store, provider, profileId, cfg, now, deps } = params;
  const reading = (deps?.usageOf ?? heldReadingOf)(profileId, now);
  if (!reading || !reading.fresh || reading.windows.length === 0) {
    return false;
  }
  let profile: PlacementProfile | undefined;
  if (deps?.profileOf) {
    profile = deps.profileOf({ provider, profileId, store });
  } else {
    const account = readStoredAccounts(store)[profileId];
    profile = readProviderPlacementProfileWithPlugin({
      provider,
      config: cfg,
      context: {
        provider,
        profileId,
        ...(account?.plan ? { plan: account.plan } : {}),
        ...(account?.planLabel ? { planLabel: account.planLabel } : {}),
        ...(account?.rateTier ? { rateTier: account.rateTier } : {}),
      },
    });
  }
  if (!profile || profile.stopNewAt === undefined) {
    return false;
  }
  return isPastPlanOwnStop(
    {
      profileId,
      profile,
      windows: reading.windows,
      fresh: reading.fresh,
      recentPlacements: 0,
    },
    normalizePlacementStopPercentLeft(cfg?.auth?.placement?.stopPercentLeft),
  );
}

/** Per-walk memoized predicate for `selectAuthProfile` / `resolveAuthProfileOrder`. */
export function planOwnStopMatcher(params: {
  store: AuthProfileStore;
  provider: string;
  cfg?: PlayerOneConfig;
  now?: number;
  deps?: PlanOwnStopDeps;
}): (profileId: string) => boolean {
  const ts = params.now ?? Date.now();
  const cache = new Map<string, boolean>();
  return (profileId: string) => {
    const cached = cache.get(profileId);
    if (cached !== undefined) {
      return cached;
    }
    const result = isProfilePastPlanOwnStop({
      store: params.store,
      provider: params.provider,
      profileId,
      cfg: params.cfg,
      now: ts,
      deps: params.deps,
    });
    cache.set(profileId, result);
    return result;
  };
}
