/**
 * The placer's wiring (account placement, part 4): the accounts a session may
 * start on, what each provider says their plans are worth, the room the usage
 * snapshot shows, and the account written on the session's row.
 *
 * Every path that starts a session goes through here once, when the row has no
 * account: an operator's chat (`session-override.ts`) and the `agent` path
 * (`commands/agent.ts`: teammate start, spawned helpers, job workers). After
 * that the session keeps its account; it moves only through the failover, and
 * the account it moved to is written back at the turn's end
 * (`run/session-last-turn-store.ts`).
 */

import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { peekProviderUsageSnapshots } from "../../infra/provider-usage.load.js";
import type { UsageWindow } from "../../infra/provider-usage.types.js";
import { readProviderPlacementProfileWithPlugin } from "../../plugins/provider-runtime.js";
import { readStoredAccounts } from "./accounts.js";
import { resolveAuthProfileOrder } from "./order.js";
import {
  DEFAULT_PLACEMENT_PROFILE,
  DEFAULT_PLACEMENT_STRATEGY,
  placeAccount,
  type PlacementProfile,
  type PlacementStrategy,
} from "./placer.js";
import { type RecentPlacements, sessionPlacements } from "./placement-recent.js";
import type { AuthProfileStore } from "./types.js";
import { isProfileInCooldown } from "./usage.js";

export type SessionPlacementDeps = {
  /** The account's latest usage windows, read from what is held; undefined when it has not been read. */
  usageOf: (profileId: string, now: number) => readonly UsageWindow[] | undefined;
  /** What the account's provider says its plan is worth; undefined for the placer's default. */
  profileOf: (params: { provider: string; profileId: string; store: AuthProfileStore }) => PlacementProfile | undefined;
  recent: RecentPlacements;
};

function heldUsageOf(profileId: string, now: number): readonly UsageWindow[] | undefined {
  const snapshot = peekProviderUsageSnapshots(now).find((s) => s.profileId === profileId);
  if (!snapshot || snapshot.windows.length === 0) {
    return undefined;
  }
  // A window that has reset since it was read is empty now, whatever it read then.
  return snapshot.windows.map((w) => (w.resetAt !== undefined && w.resetAt <= now ? { ...w, usedPercent: 0 } : w));
}

function pluginProfileOf(params: {
  provider: string;
  profileId: string;
  store: AuthProfileStore;
  cfg?: PlayerOneConfig;
}): PlacementProfile | undefined {
  const account = readStoredAccounts(params.store)[params.profileId];
  return readProviderPlacementProfileWithPlugin({
    provider: params.provider,
    config: params.cfg,
    context: {
      provider: params.provider,
      profileId: params.profileId,
      ...(account?.plan ? { plan: account.plan } : {}),
      ...(account?.planLabel ? { planLabel: account.planLabel } : {}),
      ...(account?.rateTier ? { rateTier: account.rateTier } : {}),
    },
  });
}

function liveDeps(cfg?: PlayerOneConfig): SessionPlacementDeps {
  return {
    usageOf: heldUsageOf,
    profileOf: (params) => pluginProfileOf({ ...params, cfg }),
    recent: sessionPlacements,
  };
}

/** The operator's placement setting (`auth.placement`), spread by default. */
export function resolvePlacementStrategy(cfg?: PlayerOneConfig): PlacementStrategy {
  return cfg?.auth?.placement?.strategy ?? DEFAULT_PLACEMENT_STRATEGY;
}

/**
 * The account a new session of `provider` starts on, recorded as placed. Undefined when the provider has no
 * eligible account. When every eligible account is cooled, the first in the order, as before: the run's selector then
 * yields from it.
 */
export function placeSessionAccount(params: {
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  /** Reserve only: the session may take the reserved account (a manager's session, an operator's chat). */
  mayUseReserved?: boolean;
  now?: number;
  deps?: SessionPlacementDeps;
}): string | undefined {
  const { cfg, store, provider } = params;
  const now = params.now ?? Date.now();
  const deps = params.deps ?? liveDeps(cfg);
  // The same eligibility every selection uses: parked accounts, routability, the operator's yes for a billing account.
  const order = resolveAuthProfileOrder({ cfg, store, provider, routableFor: "chat" });
  if (order.length === 0) {
    return undefined;
  }
  const available = order.filter((id) => !isProfileInCooldown(store, id, now));
  if (available.length === 0) {
    return order[0];
  }
  const reserved = cfg?.auth?.placement?.reserve?.trim();
  const { profileId } = placeAccount({
    strategy: resolvePlacementStrategy(cfg),
    candidates: available.map((profileId) => ({
      profileId,
      profile: deps.profileOf({ provider, profileId, store }) ?? DEFAULT_PLACEMENT_PROFILE,
      windows: deps.usageOf(profileId, now),
      recentPlacements: deps.recent.count(profileId, now),
    })),
    ...(reserved ? { reserve: { profileId: reserved, mayUse: params.mayUseReserved === true } } : {}),
  });
  if (profileId) {
    deps.recent.record(profileId, now);
  }
  return profileId;
}

/**
 * Places a session that has no account and writes it on the row as the placer's own choice (source `auto`), so the
 * run's selector keeps it while it is healthy and yields from it at a limit. A row that already has an account,
 * placed or named on purpose, is left as it is. Returns the placed account, or undefined when nothing was written; the
 * caller persists the row.
 */
export function ensureSessionAccount(params: {
  entry: SessionEntry;
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  mayUseReserved?: boolean;
  now?: number;
  deps?: SessionPlacementDeps;
}): string | undefined {
  const { entry } = params;
  if (entry.authProfileOverride?.trim()) {
    return undefined;
  }
  const placed = placeSessionAccount({ ...params, mayUseReserved: params.mayUseReserved ?? entry.role === "manager" });
  if (!placed) {
    return undefined;
  }
  entry.authProfileOverride = placed;
  entry.authProfileOverrideSource = "auto";
  entry.authProfileOverrideCompactionCount = entry.compactionCount ?? 0;
  entry.updatedAt = params.now ?? Date.now();
  return placed;
}
