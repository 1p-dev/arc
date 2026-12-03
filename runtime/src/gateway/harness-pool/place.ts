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

import {
  liveDeps,
  placeAmong,
  placeSessionAccount,
  type SessionPlacementDeps,
} from "../../agents/auth-profiles/place-session-account.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isProfileInCooldown } from "../../agents/auth-profiles/usage.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { hasMixedListedProviders, resolveMixedListedProfileOrder } from "./mixed-order.js";
import { resolveRouterAccountFamily } from "./router-family.js";

const log = createSubsystemLogger("gateway/harness-pool");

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
};

export type HarnessPlacer = (params: HarnessPlacement) => string | undefined;

/** Part 4's placer, over the harness's own list; a manager's session may take a reserved account. */
const defaultPlacer: HarnessPlacer = (params) => {
  if (hasMixedListedProviders(params.store, params.provider, params.listed)) {
    const order = resolveMixedListedProfileOrder({
      cfg: params.cfg,
      store: params.store,
      listed: params.listed,
      now: params.now,
    }).filter((id) => resolveRouterAccountFamily(params.store, id)?.disabledInRouter !== true);
    if (order.length === 0) {
      return undefined;
    }
    const available = order.filter((id) => !isProfileInCooldown(params.store, id, params.now));
    if (available.length === 0) {
      return order[0];
    }
    const baseDeps = liveDeps(params.cfg);
    const providersToRead = new Set<string>();
    for (const id of available) {
      const ownProvider = normalizeProviderId(params.store.profiles[id]?.provider ?? params.provider);
      if (ownProvider) {
        providersToRead.add(ownProvider);
      }
    }
    const mixedDeps: SessionPlacementDeps = {
      ...baseDeps,
      profileOf: ({ profileId, store }) => {
        const ownProvider = normalizeProviderId(store.profiles[profileId]?.provider ?? params.provider);
        return baseDeps.profileOf({ provider: ownProvider, profileId, store });
      },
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
