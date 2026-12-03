/**
 * Where a harness conversation starts: the account placer's answer at the conversation's first request (account
 * placement part 5). The placer is part 4's, shared with Arc's own sessions; it picks among the harness's own list,
 * spread by default, and counts its own placements so sessions started together land apart. This module is the one
 * seam the pool calls it through, so the pool knows nothing of its strategy.
 *
 * The placer is `placeSessionAccount` (`agents/auth-profiles/place-session-account.ts`) over the harness's own list,
 * so harness starts and Arc's own sessions share one count of recent placements. A placer that throws, or names an
 * account outside the list, is no answer: placement never turns a request away, and the conversation takes its list's
 * first usable account, as before.
 */

import { readStoredAccounts } from "../../agents/auth-profiles/accounts.js";
import {
  liveDeps,
  placeAmong,
  placeSessionAccount,
  type SessionPlacementDeps,
} from "../../agents/auth-profiles/place-session-account.js";
import type { PlacementProfile } from "../../agents/auth-profiles/placer.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isProfileInCooldown } from "../../agents/auth-profiles/usage.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { getRouterAccountProfile } from "../../agents/providers/router-account-profile-cache.js";
import { isRouterDerivedProfile } from "../../agents/providers/router-management-view.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readProviderPlacementProfileWithPlugin } from "../../plugins/provider-runtime.js";
import { hasMixedListedProviders, resolveMixedListedProfileOrder } from "./mixed-order.js";
import { resolveRouterAccountFamily } from "./router-family.js";

const log = createSubsystemLogger("gateway/harness-pool");

/**
 * Conservative fallback for a router-derived account whose plan is unknown and whose upstream
 * provider has no `placementProfile` hook: lowest weight and both 5h/Week windows checked,
 * never the full weight-1 default.
 */
export const CONSERVATIVE_ROUTER_PLACEMENT_PROFILE: PlacementProfile = {
  weight: 0.05,
  stopNewAt: 75,
  windows: ["5h", "Week"],
};

/**
 * Resolves the placement profile for one account in a harness pool. Direct accounts read their own
 * provider's `placementProfile` hook as before; router-derived accounts resolve through their real
 * upstream `canonicalProvider` and plan facts (cached vendor profile, router management view, or
 * stored account metadata), failing toward the most conservative profile when the plan is unknown.
 */
export function resolveHarnessPlacementProfile(params: {
  store: AuthProfileStore;
  requestedProvider: string;
  profileId: string;
  now: number;
  cfg?: PlayerOneConfig;
  baseProfileOf: SessionPlacementDeps["profileOf"];
  readPluginProfile?: typeof readProviderPlacementProfileWithPlugin;
}): PlacementProfile | undefined {
  const { store, requestedProvider, profileId, now, cfg, baseProfileOf } = params;
  const storedProfiles = store.profiles as Record<string, unknown>;
  if (!isRouterDerivedProfile(storedProfiles, profileId)) {
    const ownProvider = normalizeProviderId(store.profiles[profileId]?.provider ?? requestedProvider);
    return baseProfileOf({ provider: ownProvider, profileId, store });
  }
  const info = resolveRouterAccountFamily(store, profileId);
  const upstreamProvider = info?.canonicalProvider ?? normalizeProviderId(requestedProvider);
  const cached = info ? getRouterAccountProfile(info.routerProvider, info.ref, now) : undefined;
  const storedAccount = readStoredAccounts(store)[profileId];
  const plan = cached?.plan ?? info?.plan ?? storedAccount?.plan;
  const planLabel = cached?.planLabel ?? storedAccount?.planLabel;
  const rateTier = cached?.rateTier ?? storedAccount?.rateTier;
  const readPlugin = params.readPluginProfile ?? readProviderPlacementProfileWithPlugin;
  const pluginProfile = upstreamProvider
    ? readPlugin({
        provider: upstreamProvider,
        ...(cfg ? { config: cfg } : {}),
        context: {
          provider: upstreamProvider,
          profileId,
          ...(plan ? { plan } : {}),
          ...(planLabel ? { planLabel } : {}),
          ...(rateTier ? { rateTier } : {}),
        },
      })
    : undefined;
  if (pluginProfile) {
    return pluginProfile;
  }
  // When the upstream provider has no `placementProfile` hook yet, any non-empty plan fact (e.g. Codex "plus")
  // intentionally falls through to `DEFAULT_PLACEMENT_PROFILE` (weight 1, primary window) so it matches direct
  // accounts of that provider — this branch is parity with direct accounts, not conservative. Only an unknown
  // plan (no plan/planLabel/rateTier) takes `CONSERVATIVE_ROUTER_PLACEMENT_PROFILE`.
  return plan || planLabel || rateTier ? undefined : CONSERVATIVE_ROUTER_PLACEMENT_PROFILE;
}

export type HarnessPlacement = {
  store: AuthProfileStore;
  provider: string;
  cfg?: PlayerOneConfig;
  /** The harness's own list of this provider's accounts, in the operator's order: the only candidates. */
  listed: readonly string[];
  now: number;
  /** The session's role in its arc, for a strategy that keeps room for managers. */
  role?: string;
  /** The session placed, for the placer's own log. */
  sessionKey: string;
  /** Optional placement dependency overrides for deterministic tests. */
  deps?: Partial<SessionPlacementDeps>;
  /** Optional plugin profile reader override for deterministic tests. */
  readPluginProfile?: typeof readProviderPlacementProfileWithPlugin;
};

export type HarnessPlacer = (params: HarnessPlacement) => string | undefined;

/** Part 4's placer, over the harness's own list; a manager's session may take a reserved account. */
const defaultPlacer: HarnessPlacer = (params) => {
  const storedProfiles = params.store.profiles as Record<string, unknown>;
  const hasRouterAccount = params.listed.some((id) => isRouterDerivedProfile(storedProfiles, id));
  if (hasRouterAccount || hasMixedListedProviders(params.store, params.provider, params.listed)) {
    const order = resolveMixedListedProfileOrder({
      cfg: params.cfg,
      store: params.store,
      listed: params.listed,
      now: params.now,
    }).filter((id) => {
      const info = resolveRouterAccountFamily(params.store, id);
      return info?.disabledInRouter !== true && (info === undefined || info.models.length > 0);
    });
    if (order.length === 0) {
      return undefined;
    }
    const available = order.filter((id) => !isProfileInCooldown(params.store, id, params.now));
    if (available.length === 0) {
      return order[0];
    }
    const baseDeps: SessionPlacementDeps = {
      ...liveDeps(params.cfg),
      ...params.deps,
    };
    const providersToRead = new Set<string>();
    for (const id of available) {
      const ownProvider = normalizeProviderId(params.store.profiles[id]?.provider ?? params.provider);
      if (ownProvider) {
        providersToRead.add(ownProvider);
      }
    }
    const mixedDeps: SessionPlacementDeps = {
      ...baseDeps,
      profileOf: ({ profileId, store }) =>
        resolveHarnessPlacementProfile({
          store,
          requestedProvider: params.provider,
          profileId,
          now: params.now,
          ...(params.cfg ? { cfg: params.cfg } : {}),
          baseProfileOf: baseDeps.profileOf,
          ...(params.readPluginProfile ? { readPluginProfile: params.readPluginProfile } : {}),
        }),
      requestRead: () => {
        for (const p of providersToRead) {
          baseDeps.requestRead(p);
        }
      },
    };
    return placeAmong({
      store: params.store,
      provider: params.provider,
      ...(params.cfg ? { cfg: params.cfg } : {}),
      among: available,
      now: params.now,
      mayUseReserved: params.role === "manager",
      deps: mixedDeps,
    }).profileId;
  }
  return placeSessionAccount({
    store: params.store,
    provider: params.provider,
    ...(params.cfg ? { cfg: params.cfg } : {}),
    listed: params.listed,
    now: params.now,
    mayUseReserved: params.role === "manager",
    ...(params.deps ? { deps: { ...liveDeps(params.cfg), ...params.deps } } : {}),
  });
};

let placer: HarnessPlacer = defaultPlacer;

/** The placer the pool asks, for a test; undefined puts part 4's back. */
export function setHarnessPlacerForTests(next: HarnessPlacer | undefined): void {
  placer = next ?? defaultPlacer;
}

/** The account the placer gives a new conversation, when it gives one of the harness's own list. */
export function placeHarnessAccount(params: HarnessPlacement): string | undefined {
  if (params.listed.length === 0) {
    return undefined;
  }
  try {
    const placed = placer(params);
    if (placed && params.listed.includes(placed)) {
      log.info(`evt=harness-pool-placed session=${params.sessionKey} provider=${params.provider} profile=${placed}`);
      return placed;
    }
    if (placed) {
      log.warn(
        `evt=harness-pool-placed-unlisted session=${params.sessionKey} provider=${params.provider} profile=${placed}`,
      );
    }
  } catch (error) {
    log.warn(
      `evt=harness-pool-place-failed session=${params.sessionKey} provider=${params.provider} error=${String(error)}`,
    );
  }
  return undefined;
}
