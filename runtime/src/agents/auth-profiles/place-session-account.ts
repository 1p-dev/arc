/**
 * The placer's wiring (account placement, part 4): the accounts a session may
 * start on, what each provider says their plans are worth, the room the usage
 * snapshot shows, and the account written on the session's row.
 *
 * Every path that runs a turn settles the session's account here, by one rule
 * (`settleSessionAccount`): an operator's chat (`session-override.ts`) and the
 * `agent` path (`commands/agent.ts`: teammate start, spawned helpers, job
 * workers). The session keeps its account until that account cannot serve; a
 * move inside a turn goes through the failover, and the account it moved to is
 * written back at the turn's end (`run/session-last-turn-store.ts`).
 */

import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { readProviderPlacementProfileWithPlugin } from "../../plugins/provider-runtime.js";
import { readStoredAccounts } from "./accounts.js";
import { resolveAuthProfileOrder } from "./order.js";
import { heldReadingOf, type PlacementReading, requestUsageRead } from "./placement-reading.js";
import { type RecentPlacements, sessionPlacements } from "./placement-recent.js";
import {
  DEFAULT_PLACEMENT_PROFILE,
  DEFAULT_PLACEMENT_STRATEGY,
  placeAccount,
  type PlacementProfile,
  type PlacementStrategy,
} from "./placer.js";
import type { AuthProfileStore } from "./types.js";
import { isProfileInCooldown, isProfileInUsageCooldown } from "./usage.js";

export type SessionPlacementDeps = {
  /** The account's held usage reading (`placement-reading.ts`); undefined when it has never been read. */
  usageOf: (profileId: string, now: number) => PlacementReading | undefined;
  /** What the account's provider says its plan is worth; undefined for the placer's default. */
  profileOf: (params: { provider: string; profileId: string; store: AuthProfileStore }) => PlacementProfile | undefined;
  recent: RecentPlacements;
  /** Asks, in the background and never forced, for a read of the provider's accounts. */
  requestRead: (provider: string) => void;
};

export { readingOf } from "./placement-reading.js";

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
    usageOf: heldReadingOf,
    profileOf: (params) => pluginProfileOf({ ...params, cfg }),
    recent: sessionPlacements,
    requestRead: (provider) => requestUsageRead(provider, cfg),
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
  /**
   * A coding harness's own pool, in its order: the only accounts to choose among, as the endpoint's walk reads it
   * (`protocol-proxy-account-walk.ts`). Without it, the accounts routable for chat.
   */
  listed?: readonly string[];
  now?: number;
  deps?: SessionPlacementDeps;
}): string | undefined {
  const { cfg, store, provider } = params;
  const now = params.now ?? Date.now();
  const deps = params.deps ?? liveDeps(cfg);
  // The same eligibility every selection uses: parked accounts, routability, the operator's yes for a billing account.
  const order = resolveAuthProfileOrder({
    cfg,
    store,
    provider,
    ...(params.listed ? { listed: params.listed } : { routableFor: "chat" as const }),
  });
  if (order.length === 0) {
    return undefined;
  }
  const available = order.filter((id) => !isProfileInCooldown(store, id, now));
  if (available.length === 0) {
    return order[0];
  }
  const candidates = available.map((profileId) => {
    const reading = deps.usageOf(profileId, now);
    return {
      profileId,
      profile: deps.profileOf({ provider, profileId, store }) ?? DEFAULT_PLACEMENT_PROFILE,
      ...(reading ? { windows: reading.windows, fresh: reading.fresh } : {}),
      recentPlacements: deps.recent.count(profileId, now),
    };
  });
  // An account the placer cannot read is weighed as full (placer.ts); ask for a reading so the next placement has one.
  if (candidates.some((c) => c.windows === undefined || c.fresh === false)) {
    deps.requestRead(provider);
  }
  const reserved = cfg?.auth?.placement?.reserve?.trim();
  const { profileId } = placeAccount({
    strategy: resolvePlacementStrategy(cfg),
    candidates,
    ...(reserved ? { reserve: { profileId: reserved, mayUse: params.mayUseReserved === true } } : {}),
  });
  if (profileId) {
    deps.recent.record(profileId, now);
  }
  return profileId;
}

/**
 * The one rule for a session's account, on every path that runs a turn: an operator's chat
 * (`session-override.ts`) and the `agent` path (`commands/agent.ts`: teammates, spawned helpers, job workers, system
 * turns). A row with no account is placed. A placed account (source `auto`) is kept for the session's life, so its
 * prompt cache stays warm, and is replaced only when it cannot serve: a usage limit, a failure window, a disable or
 * an expired credential (`isProfileInCooldown`). A compaction, a new session id on the row and a fuller meter move
 * nothing (Frank's account-placement rule 4, 23 Nov 2026). An account named on purpose (source `user`) is never
 * replaced here.
 *
 * Writes the new account on the row as the placer's own and returns it; returns undefined when nothing was written.
 * The caller persists the row.
 */
export function settleSessionAccount(params: {
  entry: SessionEntry;
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  mayUseReserved?: boolean;
  now?: number;
  deps?: SessionPlacementDeps;
}): string | undefined {
  const { entry } = params;
  const current = entry.authProfileOverride?.trim() || undefined;
  if (current) {
    if (sessionAccountSource(entry) === "user") {
      return undefined;
    }
    if (!isProfileInCooldown(params.store, current, params.now)) {
      return undefined;
    }
  }
  const placed = placeSessionAccount({ ...params, mayUseReserved: params.mayUseReserved ?? entry.role === "manager" });
  // Only an account stored under the provider's own id: the agent path clears a row's account whose stored provider
  // differs (an auth alias such as `volcengine-plan` for `volcengine`), so writing one would be cleared and placed
  // again on every turn.
  if (!placed || placed === current || params.store.profiles[placed]?.provider !== params.provider) {
    return undefined;
  }
  entry.authProfileOverride = placed;
  entry.authProfileOverrideSource = "auto";
  entry.authProfileOverrideCompactionCount = entry.compactionCount ?? 0;
  entry.updatedAt = params.now ?? Date.now();
  return placed;
}

/**
 * Who chose the row's account. A row written before the source was recorded counts as the placer's when it carries
 * the placement's compaction mark, and as the user's otherwise.
 */
export function sessionAccountSource(entry: SessionEntry): "auto" | "user" | undefined {
  if (!entry.authProfileOverride?.trim()) {
    return undefined;
  }
  return (
    entry.authProfileOverrideSource ?? (typeof entry.authProfileOverrideCompactionCount === "number" ? "auto" : "user")
  );
}

/**
 * The account a run started on, when it was the placer's own (`auto`) and the run moved off it at a limit (it is cooled
 * now) to serve on `servedOn`, another account of the same provider. The session then keeps `servedOn`
 * (`persistSessionLastTurn`). Undefined for a rotation off a healthy account (one model's refusal, a transient error),
 * a move to another provider, or an account the user named.
 */
export function placedAccountMovedAtLimit(params: {
  store: AuthProfileStore;
  startedOn?: string;
  startedOnSource?: "auto" | "user";
  servedOn?: string;
  now?: number;
}): string | undefined {
  const { store, startedOn, servedOn } = params;
  if (params.startedOnSource !== "auto" || !startedOn || !servedOn || startedOn === servedOn) {
    return undefined;
  }
  // A real usage cooldown only: a short throttle or a transient error moves nothing for good.
  if (!isProfileInUsageCooldown(store, startedOn, params.now)) {
    return undefined;
  }
  const provider = store.profiles[startedOn]?.provider;
  return provider && store.profiles[servedOn]?.provider === provider ? startedOn : undefined;
}
