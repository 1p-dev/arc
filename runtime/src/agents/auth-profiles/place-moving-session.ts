/**
 * Account placement, part 6: when an account fills. The sessions that must leave an account go where the placer says
 * (`placeMovingSession`), and a quiet session whose cache has gone cold may leave an account past its stop point for
 * free (`moveColdSessionAccount`). The wiring they share is `place-session-account.ts`.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { chainAccountMove, fellOver, standingAccountMove } from "../../config/sessions/account-move.js";
import { noteFastModeAccount } from "../../config/sessions/fast-mode-account.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { awakeOrAll, isAccountResting } from "./account-rest.js";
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
import { isAtLimit, isPastStopPoint } from "./placer.js";
import { accountMoveFacts, billsInPlaceOfPlan, mayGoToPlan } from "./plan-reset.js";
import { noteStartedInPlaceOfPlan, returnToPlanAccount } from "./return-to-plan.js";
import { providerKeepsOneAccount } from "./stays-on-account.js";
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
 *   differs from the current one, unless the chat fell over to the one it is on and that one still has room: it never
 *   goes back because its old account recovered. Nor does it leave the account a default or a rule names
 *   (`namedByRoute`) while that has room: that one goes first, wherever the pool's order has it. Under `spread` and
 *   `reserve`, off an account past its stop point on a current reading onto another account with room.
 * - Under `spread` and `reserve`, an `auto` session on a plan whose provider declares an early stop
 *   (`profile.stopNewAt`, e.g. Claude Pro at 75%) that is past that stop on a current reading also evacuates at turn
 *   start even while warm (`cause: "plan_stop"`, paying one full cache write) when another account has room, so one
 *   busy session cannot run a Pro to 100%.
 *
 * Pinned sessions (`authProfileOverrideSource !== "auto"`), plans without a provider `stopNewAt` while warm (Max),
 * warm `fill` sessions, unread/stale accounts, sessions with no other open account, and every session of a provider that
 * allows no move between accounts stay put. The caller persists the row.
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
  /** The account a default or a rule names for the turn. */
  namedByRoute?: string;
  now?: number;
  deps?: SessionPlacementDeps;
}): string | undefined {
  const { entry, cfg, store, provider } = params;
  const now = params.now ?? Date.now();
  const current = entry.authProfileOverride?.trim();
  if (!current || entry.authProfileOverrideSource !== "auto" || store.profiles[current]?.provider !== provider) {
    return undefined;
  }
  if (providerKeepsOneAccount(provider)) {
    return undefined;
  }
  const deps = params.deps ?? liveDeps(cfg);
  const strategy = resolvePlacementStrategy(cfg, params.poolId ? { poolId: params.poolId } : undefined);
  const fillsLike = strategy === "fill" || strategy === "soonest-refill";
  const isCold = params.cacheColdAt !== undefined && now >= params.cacheColdAt;
  const currentCandidate = candidateOf({ store, provider, profileId: current, now, deps });
  const stopLeft = placementStopPercentLeft(cfg);
  const pastOwnPlanStop =
    !fillsLike && currentCandidate.profile.stopNewAt !== undefined && isPastStopPoint(currentCandidate, stopLeft);
  if (!isCold && !pastOwnPlanStop) {
    return undefined;
  }
  if (!fillsLike && !pastOwnPlanStop && !isPastStopPoint(currentCandidate, stopLeft)) {
    return undefined;
  }
  const rests = isAccountResting(current, params.modelId, now);
  const isMeantToBeHere = current === params.namedByRoute || fellOver(entry);
  if (fillsLike && isMeantToBeHere && !rests && !isAtLimit(currentCandidate)) {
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
    reservedInPlace: true,
  });
  const plans = standingAccountMove(entry)?.plans;
  const candidates = awakeOrAll(
    order.filter(
      (id) =>
        (fillsLike || id !== current) &&
        !isProfileUnavailableForModel(store, id, params.modelId, now) &&
        // Nor from an account that bills per use onto a plan that has yet to reset before it takes the chat back (`plan-reset.ts`).
        (!billsInPlaceOfPlan(store, current, id, params.modelId) ||
          mayGoToPlan({ plans, plan: id, modelId: params.modelId, now })),
    ),
    params.modelId,
    now,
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
  noteFastModeAccount(entry, current, now);
  entry.authProfileOverride = next;
  entry.authProfileOverrideSource = "auto";
  entry.authProfileOverrideCompactionCount = entry.compactionCount ?? 0;
  entry.authProfileMove = chainAccountMove(
    entry.authProfileMove,
    { from: current, to: next, at: now, cause: rests ? "unavailable" : isCold ? "cache_cold" : "plan_stop" },
    accountMoveFacts({ store, from: current, to: next, modelId: params.modelId, now, usageOf: deps.usageOf }),
  );
  entry.updatedAt = now;
  return next;
}

/**
 * The account for a turn about to start, on either path (the chat's `resolveSessionAuthProfileOverride`, the `agent`
 * path in `commands/agent.ts`): back to its plan for a chat on an account that bills per use (`return-to-plan.ts`), else
 * `settleSessionAccount`'s rule (placed once, kept until it cannot serve), then, when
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
  /** The account a default or a rule names for the turn (`returnToPlanAccount`, `moveColdSessionAccount`). */
  namedByRoute?: string;
  /** The account in the chat's model that can't be used (`settleSessionAccount`). */
  leaves?: string;
  /** A turn starts and no run is active, so a chat may go back to its plan. Implied by `coldMove`. */
  startsTurn?: boolean;
  now?: number;
  deps?: SessionPlacementDeps;
}): string | undefined {
  const isNew = !params.entry.authProfileOverride?.trim() && !params.leaves;
  const mayReturn = params.startsTurn === true || params.coldMove !== undefined;
  const settled = (mayReturn ? returnToPlanAccount(params) : undefined) ?? settleSessionAccount(params);
  if (settled && isNew) {
    const mayUseReserved = params.mayUseReserved ?? params.entry.role === "manager";
    noteStartedInPlaceOfPlan(params.entry, { ...params, placed: settled, mayUseReserved });
  }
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
    ...(params.namedByRoute ? { namedByRoute: params.namedByRoute } : {}),
    ...(params.now !== undefined ? { now: params.now } : {}),
    ...(params.deps ? { deps: params.deps } : {}),
  });
}
