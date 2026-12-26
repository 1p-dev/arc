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

import { normalizePlacementStopPercentLeft } from "../../canon/placement-stop.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { chainAccountMove } from "../../config/sessions/account-move.js";
import { noteFastModeAccount } from "../../config/sessions/fast-mode-account.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { readProviderPlacementProfileWithPlugin } from "../../plugins/provider-runtime.js";
import { DEFAULT_ACCOUNT_POOL_ID, isPoolListFenced, readAccountPool } from "../routing/pools-store.js";
import { awakeOrAll } from "./account-rest.js";
import { readStoredAccounts } from "./accounts.js";
import { isProfileModelInCooldown } from "./model-cooldowns.js";
import { isProfileUnavailableForModel, resolveAuthProfileOrder } from "./order.js";
import { heldReadingOf, type PlacementReading, requestUsageRead } from "./placement-reading.js";
import { type RecentPlacements, sessionPlacements } from "./placement-recent.js";
import {
  DEFAULT_PLACEMENT_PROFILE,
  DEFAULT_PLACEMENT_STRATEGY,
  placeAccount,
  type Placement,
  type PlacementCandidate,
  type PlacementProfile,
  type PlacementStrategy,
  type PlacementWhy,
} from "./placer.js";
import { accountMoveFacts } from "./plan-reset.js";
import { staysOnAccountAtLimit } from "./stays-at-limit.js";
import type { AuthProfileStore } from "./types.js";
import { isProfileInUsageCooldown } from "./usage.js";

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

export function liveDeps(cfg?: PlayerOneConfig): SessionPlacementDeps {
  return {
    usageOf: heldReadingOf,
    profileOf: (params) => pluginProfileOf({ ...params, cfg }),
    recent: sessionPlacements,
    requestRead: (provider) => requestUsageRead(provider, cfg),
  };
}

/** The operator's stop (`auth.placement.stopPercentLeft`); undefined (the default) when unset or out of bounds. */
export function placementStopPercentLeft(cfg?: PlayerOneConfig): number | undefined {
  return normalizePlacementStopPercentLeft(cfg?.auth?.placement?.stopPercentLeft);
}

/**
 * The effective placement strategy: a pool's own override (`account_pools.placement`) when set, otherwise the
 * install-wide setting (`auth.placement.strategy`, spread by default). Unbound legacy harnesses (`listed: true`
 * without `poolId`) inherit the install-wide setting without reading Default Pool.
 */
export function resolvePlacementStrategy(
  cfg?: PlayerOneConfig,
  opts?: { poolId?: string; listed?: boolean },
): PlacementStrategy {
  const poolId = opts?.poolId?.trim().toLowerCase() || (!opts?.listed ? DEFAULT_ACCOUNT_POOL_ID : undefined);
  if (poolId) {
    try {
      const poolPlacement = readAccountPool(poolId)?.placement;
      if (poolPlacement) {
        return poolPlacement;
      }
    } catch {
      // Fail open to the install-wide setting when routing.db is unavailable.
    }
  }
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
  /** Optional model id so accounts with an active per-model cooldown or unreachable router are skipped. */
  modelId?: string;
  /** Optional active account pool ID (D-1203) restricting placement strictly to accounts in the active pool. */
  poolId?: string;
  /** Reserve only: the session may take the reserved account (a manager's session, an operator's chat). */
  mayUseReserved?: boolean;
  /**
   * A coding harness's own pool, in its order: the only accounts to choose among, as the endpoint's walk reads it
   * (`protocol-proxy-account-walk.ts`). Without it, the accounts routable for chat.
   */
  listed?: readonly string[];
  now?: number;
  deps?: SessionPlacementDeps;
  /** Told why the placer chose, for a placement log; not called when no placer ran (no account, or all cooled). */
  explain?: (why: PlacementWhy) => void;
}): string | undefined {
  const { cfg, store, provider } = params;
  const now = params.now ?? Date.now();
  const deps = params.deps ?? liveDeps(cfg);
  // The same eligibility every selection uses: parked accounts, routability, the operator's yes for a billing account.
  const order = resolveAuthProfileOrder({
    cfg,
    store,
    provider,
    now,
    ...(params.modelId ? { modelId: params.modelId } : {}),
    ...(params.poolId ? { poolId: params.poolId } : {}),
    ...(params.listed ? { listed: params.listed } : { routableFor: "chat" as const }),
  });
  if (order.length === 0) {
    return undefined;
  }
  const available = awakeOrAll(
    order.filter((id) => !isProfileUnavailableForModel(store, id, params.modelId, now)),
    params.modelId,
    now,
  );
  if (available.length === 0) {
    return order[0];
  }
  return placeAmong({
    cfg,
    store,
    provider,
    among: available,
    ...(params.poolId ? { poolId: params.poolId } : {}),
    ...(params.listed ? { listed: true } : {}),
    ...(params.mayUseReserved !== undefined ? { mayUseReserved: params.mayUseReserved } : {}),
    now,
    deps,
    ...(params.explain ? { explain: params.explain } : {}),
  }).profileId;
}

export function candidateOf(params: {
  store: AuthProfileStore;
  provider: string;
  profileId: string;
  now: number;
  deps: SessionPlacementDeps;
}): PlacementCandidate {
  const { store, provider, profileId, now, deps } = params;
  const reading = deps.usageOf(profileId, now);
  return {
    profileId,
    profile: deps.profileOf({ provider, profileId, store }) ?? DEFAULT_PLACEMENT_PROFILE,
    ...(reading ? { windows: reading.windows, fresh: reading.fresh } : {}),
    recentPlacements: deps.recent.count(profileId, now),
  };
}

/** The placer over `among` (eligible, healthy, in the operator's order), recorded as placed. */
export function placeAmong(params: {
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  among: readonly string[];
  poolId?: string;
  /** True when placing over a harness's own `listed` accounts (so an unbound harness does not read Default Pool). */
  listed?: boolean;
  mayUseReserved?: boolean;
  now: number;
  deps: SessionPlacementDeps;
  /** Count the pick as a placement (default). False: the caller records it only if the session really goes there. */
  record?: boolean;
  explain?: (why: PlacementWhy) => void;
}): Placement {
  const { cfg, store, provider, now, deps } = params;
  const candidates = params.among.map((profileId) => candidateOf({ store, provider, profileId, now, deps }));
  // An account the placer cannot read is weighed as full (placer.ts); ask for a reading so the next placement has one.
  if (candidates.some((c) => c.windows === undefined || c.fresh === false)) {
    deps.requestRead(provider);
  }
  const reserved = cfg?.auth?.placement?.reserve?.trim();
  const placement = placeAccount({
    strategy: resolvePlacementStrategy(cfg, {
      ...(params.poolId ? { poolId: params.poolId } : {}),
      ...(params.listed ? { listed: true } : {}),
    }),
    candidates,
    ...(reserved ? { reserve: { profileId: reserved, mayUse: params.mayUseReserved === true } } : {}),
    stopPercentLeft: placementStopPercentLeft(cfg),
    now,
    ...(params.explain ? { explain: params.explain } : {}),
  });
  if (placement.profileId && params.record !== false) {
    deps.recent.record(placement.profileId, now);
  }
  return placement;
}

/**
 * The one rule for a session's account, on every path that runs a turn: an operator's chat
 * (`session-override.ts`) and the `agent` path (`commands/agent.ts`: teammates, spawned helpers, job workers, system
 * turns). A row with no account is placed. A placed account (source `auto`) is kept for the session's life, so its
 * prompt cache stays warm, and is replaced only when it cannot serve: a usage limit, a failure window, a disable or
 * an expired credential (`isProfileInCooldown`). A compaction, a new session id on the row and a fuller meter move
 * nothing (Frank's account-placement rule 4, 23 Nov 2026). An account named on purpose (source `user`) is never
 * replaced here, and neither is a placed one at a limit where the provider allows no move between accounts
 * (`stays-at-limit.ts`).
 *
 * Writes the new account on the row as the placer's own and returns it; returns undefined when nothing was written.
 * The caller persists the row.
 */
export function settleSessionAccount(params: {
  entry: SessionEntry;
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  modelId?: string;
  poolId?: string;
  mayUseReserved?: boolean;
  /** The account in the chat's model that can't be used, for a chat with none on its row: the move is from that one. */
  leaves?: string;
  now?: number;
  deps?: SessionPlacementDeps;
}): string | undefined {
  const { entry } = params;
  const current = entry.authProfileOverride?.trim() || undefined;
  const currentOutsideHardPool =
    Boolean(current && isPoolListFenced(params.poolId)) &&
    !resolveAuthProfileOrder({
      cfg: params.cfg,
      store: params.store,
      provider: params.provider,
      ...(params.modelId ? { modelId: params.modelId } : {}),
      poolId: params.poolId,
      routableFor: "chat",
      ...(current && sessionAccountSource(entry) === "user" ? { named: [current] } : {}),
      now: params.now,
    }).includes(current as string);
  if (current && !currentOutsideHardPool) {
    if (sessionAccountSource(entry) === "user") {
      return undefined;
    }
    if (
      params.store.profiles[current] &&
      !isProfileUnavailableForModel(params.store, current, params.modelId, params.now)
    ) {
      return undefined;
    }
    if (staysOnAccountAtLimit({ ...params, profileId: current })) {
      return undefined;
    }
  }
  if (current && currentOutsideHardPool && sessionAccountSource(entry) === "user") {
    return undefined;
  }
  const placed = placeSessionAccount({ ...params, mayUseReserved: params.mayUseReserved ?? entry.role === "manager" });
  // Only an account stored under the provider's own id: the agent path clears a row's account whose stored provider
  // differs (an auth alias such as `volcengine-plan` for `volcengine`), so writing one would be cleared and placed
  // again on every turn.
  if (!placed || placed === current || params.store.profiles[placed]?.provider !== params.provider) {
    return undefined;
  }
  const now = params.now ?? Date.now();
  const left = current ?? params.leaves;
  noteFastModeAccount(entry, left ?? placed, now);
  if (left) {
    // Recorded as every other move is: a chat's fast mode doesn't follow it from a plan onto a key that bills per use.
    const atLimit =
      isProfileInUsageCooldown(params.store, left, now) ||
      Boolean(params.modelId && isProfileModelInCooldown(params.store, left, params.modelId, now));
    const { store, modelId } = params;
    entry.authProfileMove = chainAccountMove(
      entry.authProfileMove,
      { from: left, to: placed, at: now, cause: atLimit ? "limit" : "unavailable" },
      accountMoveFacts({ store, from: left, to: placed, modelId, now, usageOf: params.deps?.usageOf }),
    );
  }
  entry.authProfileOverride = placed;
  entry.authProfileOverrideSource = "auto";
  entry.authProfileOverrideCompactionCount = entry.compactionCount ?? 0;
  entry.updatedAt = now;
  return placed;
}

/**
 * Who chose the row's account. A row written before the source was recorded counts as the placer's when it carries
 * the placement's compaction mark, and as the user's otherwise.
 */
export function sessionAccountSource(
  entry: Pick<SessionEntry, "authProfileOverride" | "authProfileOverrideSource" | "authProfileOverrideCompactionCount">,
): "auto" | "user" | undefined {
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
 * (`persistSessionLastTurn`), written as the run leaves the account. Undefined for a rotation for any other reason,
 * which is written once the other account has answered (`placedAccountFellOver`), for a move to another provider, and
 * for an account the user named.
 */
export function placedAccountMovedAtLimit(params: {
  store: AuthProfileStore;
  startedOn?: string;
  startedOnSource?: "auto" | "user";
  servedOn?: string;
  /**
   * The accounts this run itself saw a genuine limit on (the failure verdict's `genuineRateLimit`). The usage cooldown
   * is written by an evaluation that may not cool on the first limit (a lagging meter, a burst count not yet reached),
   * so the run's own verdict keeps the move on the first limit turn (T-b9d12684d84c).
   */
  limitedThisRun?: ReadonlySet<string>;
  /**
   * Accounts removed or refused locally by outbound transport during this run (T-1211): treated like a real limit so
   * the auto session row moves to the replacement account at once even after the old profile leaves `store.profiles`.
   */
  unavailableThisRun?: ReadonlySet<string>;
  /** Provider id fallback when `startedOn` has already been removed from `store.profiles`. */
  provider?: string;
  /** Optional model id so per-model cooldowns on virtual/router accounts count as a real limit move. */
  modelId?: string;
  now?: number;
}): string | undefined {
  const { store, startedOn, servedOn } = params;
  if (params.startedOnSource !== "auto" || !startedOn || !servedOn || startedOn === servedOn) {
    return undefined;
  }
  const unavailable = params.unavailableThisRun?.has(startedOn) === true || !store.profiles[startedOn];
  const modelCooled = Boolean(params.modelId && isProfileModelInCooldown(store, startedOn, params.modelId, params.now));
  // A real limit (account usage cooldown or per-model cooldown) or an unavailable/removed account only.
  if (
    !unavailable &&
    !modelCooled &&
    params.limitedThisRun?.has(startedOn) !== true &&
    !isProfileInUsageCooldown(store, startedOn, params.now)
  ) {
    return undefined;
  }
  const provider = store.profiles[startedOn]?.provider ?? params.provider;
  return provider && store.profiles[servedOn]?.provider === provider ? startedOn : undefined;
}

/**
 * The placer's own account (`auto`) a run was on, when another account of the same provider answered in its place,
 * whatever the reason: a short overload, a passing fault, a model it refuses. The chat's history is in that one's cache
 * now, so the chat stays there. Ask only once `servedOn` has answered: a run that no account answered moves no chat.
 */
export function placedAccountFellOver(params: {
  store: AuthProfileStore;
  startedOn?: string;
  startedOnSource?: "auto" | "user";
  servedOn?: string;
}): string | undefined {
  const { store, startedOn, servedOn } = params;
  if (params.startedOnSource !== "auto" || !startedOn || !servedOn || startedOn === servedOn) {
    return undefined;
  }
  const provider = store.profiles[startedOn]?.provider;
  return provider && store.profiles[servedOn]?.provider === provider ? startedOn : undefined;
}
