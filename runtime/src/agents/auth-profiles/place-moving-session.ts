/**
 * Account placement, part 6: when an account fills. The sessions that must leave an account go where the placer says
 * (`placeMovingSession`), and a quiet session whose cache has gone cold may leave an account past its stop point for
 * free (`moveColdSessionAccount`). The wiring they share is `place-session-account.ts`.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { isProfileUnavailableForModel, resolveAuthProfileOrder } from "./order.js";
import {
  candidateOf,
  liveDeps,
  placeAmong,
  placementStopPercentLeft,
  resolvePlacementStrategy,
  type SessionPlacementDeps,
  settleSessionAccount,
} from "./place-session-account.js";
import { isPastStopPoint } from "./placer.js";
import type { AuthProfileStore } from "./types.js";

/**
 * The account a session that must move goes to (part 6): its account hit a limit, or the run otherwise passed it over,
 * and `among` are the healthy accounts the run's selector may still take, in the operator's order. The placer picks
 * among them, counting recent placements, so the sessions an account's limit moves at once spread over the others by
 * their room instead of all taking the first. Undefined only when `among` is empty.
 */
export function placeMovingSession(params: {
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  among: readonly string[];
  poolId?: string;
  now?: number;
  deps?: SessionPlacementDeps;
}): string | undefined {
  if (params.among.length === 0) {
    return undefined;
  }
  return placeAmong({
    ...params,
    mayUseReserved: false,
    now: params.now ?? Date.now(),
    deps: params.deps ?? liveDeps(params.cfg),
  }).profileId;
}

/**
 * A turn-start move for an auto-placed session (part 6).
 *
 * - When the session's cache has gone cold (`cacheColdAt` has passed: its next request is a full write anywhere), the
 *   placer may move it for free (`cause: "cache_cold"`): under `fill`, when the first non-limit account in order
 *   differs from the current one; under `spread` and `reserve`, off an account past its stop point on a current
 *   reading onto another account with room.
 * - Under `spread` and `reserve`, an `auto` session on a plan whose provider declares an early stop
 *   (`profile.stopNewAt`, e.g. Claude Pro at 75%) that is past that stop on a current reading also evacuates at turn
 *   start even while warm (`cause: "plan_stop"`, paying one full cache write) when another account has room, so one
 *   busy session cannot run a Pro to 100%.
 *
 * Pinned sessions (`authProfileOverrideSource !== "auto"`), plans without a provider `stopNewAt` while warm (Max),
 * warm `fill` sessions, unread/stale accounts, and sessions with no other open account stay put. The caller persists
 * the row.
 */
export function moveColdSessionAccount(params: {
  entry: SessionEntry;
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  modelId?: string;
  poolId?: string;
  /** When the session's last request stops being in its route's cache (`requestCacheColdAt`); undefined: unknown. */
  cacheColdAt: number | undefined;
  now?: number;
  deps?: SessionPlacementDeps;
}): string | undefined {
  const { entry, cfg, store, provider } = params;
  const now = params.now ?? Date.now();
  const current = entry.authProfileOverride?.trim();
  if (!current || entry.authProfileOverrideSource !== "auto" || store.profiles[current]?.provider !== provider) {
    return undefined;
  }
  const deps = params.deps ?? liveDeps(cfg);
  const strategy = resolvePlacementStrategy(cfg, params.poolId ? { poolId: params.poolId } : undefined);
  const isCold = params.cacheColdAt !== undefined && now >= params.cacheColdAt;
  const currentCandidate = candidateOf({ store, provider, profileId: current, now, deps });
  const stopLeft = placementStopPercentLeft(cfg);
  const pastOwnPlanStop =
    strategy !== "fill" &&
    currentCandidate.profile.stopNewAt !== undefined &&
    isPastStopPoint(currentCandidate, stopLeft);
  if (!isCold && !pastOwnPlanStop) {
    return undefined;
  }
  if (strategy !== "fill" && !pastOwnPlanStop && !isPastStopPoint(currentCandidate, stopLeft)) {
    return undefined;
  }
  const order = resolveAuthProfileOrder({
    cfg,
    store,
    provider,
    now,
    ...(params.modelId ? { modelId: params.modelId } : {}),
    ...(params.poolId ? { poolId: params.poolId } : {}),
    routableFor: "chat",
  });
  const candidates = order.filter(
    (id) => (strategy === "fill" || id !== current) && !isProfileUnavailableForModel(store, id, params.modelId, now),
  );
  if (candidates.length === 0) {
    return undefined;
  }
  const placement = placeAmong({
    cfg,
    store,
    provider,
    among: candidates,
    ...(params.poolId ? { poolId: params.poolId } : {}),
    mayUseReserved: entry.role === "manager",
    now,
    deps,
    record: false,
  });
  const next = placement.profileId;
  if (!next || next === current || placement.allPastStop || store.profiles[next]?.provider !== provider) {
    return undefined;
  }
  deps.recent.record(next, now);
  entry.authProfileOverride = next;
  entry.authProfileOverrideSource = "auto";
  entry.authProfileOverrideCompactionCount = entry.compactionCount ?? 0;
  entry.authProfileMove = { from: current, to: next, at: now, cause: isCold ? "cache_cold" : "plan_stop" };
  entry.updatedAt = now;
  return next;
}

/**
 * The account for a turn about to start, on either path (the chat's `resolveSessionAuthProfileOverride`, the `agent`
 * path in `commands/agent.ts`): `settleSessionAccount`'s rule (placed once, kept until it cannot serve), then, when
 * the caller says the turn may move (`coldMove`: no run is active for the session), a quiet session's free move. Writes
 * the account on the row and returns it when it changed; undefined when nothing was written. The caller persists.
 */
export function settleSessionAccountForTurn(params: {
  entry: SessionEntry;
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  modelId?: string;
  poolId?: string;
  mayUseReserved?: boolean;
  /** No run is active for the session, so its cache is as old as its last request; with when that request goes cold. */
  coldMove?: { cacheColdAt: number | undefined };
  now?: number;
  deps?: SessionPlacementDeps;
}): string | undefined {
  const settled = settleSessionAccount(params);
  if (settled || !params.coldMove) {
    return settled;
  }
  return moveColdSessionAccount({
    entry: params.entry,
    ...(params.cfg ? { cfg: params.cfg } : {}),
    store: params.store,
    provider: params.provider,
    ...(params.modelId ? { modelId: params.modelId } : {}),
    ...(params.poolId ? { poolId: params.poolId } : {}),
    cacheColdAt: params.coldMove.cacheColdAt,
    ...(params.now !== undefined ? { now: params.now } : {}),
    ...(params.deps ? { deps: params.deps } : {}),
  });
}
