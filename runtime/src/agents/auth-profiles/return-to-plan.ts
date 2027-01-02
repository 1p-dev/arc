/**
 * A chat that fell over to another account stays on it: going back would load its whole history uncached a second time.
 * The one exception is a chat Arc moved from a plan onto an account that bills per use. Staying would keep adding to a
 * bill, so it goes back at the start of a turn, once the plan it left, or another of its pool, can serve. A chat that starts on
 * an account that bills per use because the plan before it could not serve goes to that plan in the same way.
 *
 * Only a stand-in is left: an account that the pool's fill order, a rule or the agent's route puts first is where the
 * chat is meant to be. And there is no back and forth: a plan the chat has left twice takes it back only once its limit
 * has really reset (`plan-reset.ts`). Where the provider allows no move between accounts (`stays-on-account.ts`), no chat
 * goes back: its account works, and Arc doesn't leave a working one there by itself.
 */

import { profilesRefusingModel } from "../../canon/model-account-refusal.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  accountsLeft,
  chainAccountMove,
  plansStartedInPlaceOf,
  standingAccountMove,
} from "../../config/sessions/account-move.js";
import { noteFastModeAccount } from "../../config/sessions/fast-mode-account.js";
import type { PlanDeparture, SessionEntry } from "../../config/sessions/types.js";
import { switchedOffRouterOf } from "../providers/switched-off.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool } from "../routing/pools-store.js";
import { isAccountResting } from "./account-rest.js";
import { isProfileUnavailableForModel, resolveAuthProfileOrder } from "./order.js";
import {
  candidateOf,
  liveDeps,
  placementStopPercentLeft,
  resolvePlacementStrategy,
  type SessionPlacementDeps,
} from "./place-session-account.js";
import { isAtLimit, isNearFiveHourLimit, isPastStopPoint } from "./placer.js";
import { billsInPlaceOfPlan, mayGoToPlan } from "./plan-reset.js";
import { tryPlanWhenDue } from "./plan-try.js";
import { accountKindOfStoredProfile } from "./routability.js";
import { providerKeepsOneAccount } from "./stays-on-account.js";
import type { AuthProfileStore } from "./types.js";

type PlanQuestion = {
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  modelId?: string;
  poolId?: string;
  /** A coding harness's own list, in its order. */
  listed?: readonly string[];
  now: number;
  deps: SessionPlacementDeps;
};

/** Whether the plan account could take the chat now: its router switched on, at no limit, not resting, and with room. */
function planCanServe(question: PlanQuestion, profileId: string): boolean {
  const { cfg, store, provider, modelId, poolId, listed, now, deps } = question;
  if (
    switchedOffRouterOf(store, profileId) !== undefined ||
    isProfileUnavailableForModel(store, profileId, modelId, now) ||
    isAccountResting(profileId, modelId, now)
  ) {
    return false;
  }
  const candidate = candidateOf({ store, provider, profileId, now, deps });
  const scope = { ...(poolId ? { poolId } : {}), ...(listed ? { listed: true } : {}) };
  const strategy = resolvePlacementStrategy(cfg, scope);
  return (
    !isAtLimit(candidate) &&
    (strategy === "fill" ||
      (strategy === "soonest-refill"
        ? !isNearFiveHourLimit(candidate)
        : !isPastStopPoint(candidate, placementStopPercentLeft(cfg))))
  );
}

/** The pool's own order, whoever rests in it or is behind a switched-off router now. */
function poolOrder(question: Omit<PlanQuestion, "deps">): readonly string[] {
  const { cfg, store, provider, poolId, now } = question;
  try {
    const pool = readAccountPool(poolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID);
    if (pool) {
      return pool.accountOrder;
    }
  } catch {
    // Read from the accounts' own order below.
  }
  const awake = { ...store, usageStats: {} };
  return resolveAuthProfileOrder({
    cfg,
    store: awake,
    provider,
    now,
    ...(poolId ? { poolId } : {}),
    routableFor: "chat",
    keepSwitchedOffRouters: true,
  });
}

/**
 * Whether `standIn` bills per use only because the plan could not serve. Where the pool fills in order, that asks for
 * the plan ahead of it: a key the operator put first is where chats are meant to be.
 */
export function standsInForPlan(
  params: Pick<PlanQuestion, "cfg" | "store" | "provider" | "modelId" | "poolId"> & {
    standIn: string;
    plan: string;
    /** The account a default, a rule or a routing entry names: it goes first, wherever the pool's order has it. */
    namedByRoute?: string;
    /** A coding harness's own list, in its order. */
    listed?: readonly string[];
    now?: number;
  },
): boolean {
  const { cfg, store, modelId, poolId, standIn, plan, listed } = params;
  if (!billsInPlaceOfPlan(store, standIn, plan, modelId)) {
    return false;
  }
  const scope = { ...(poolId ? { poolId } : {}), ...(listed ? { listed: true } : {}) };
  if (plan === params.namedByRoute || resolvePlacementStrategy(cfg, scope) !== "fill") {
    return true;
  }
  const order = listed ?? poolOrder({ ...params, now: params.now ?? Date.now() });
  return order.indexOf(plan) < order.indexOf(standIn);
}

/** The account kept back for a pool that reserves one, for a chat that may not take it. */
function keptBackAccount(
  params: Pick<PlanQuestion, "cfg" | "poolId"> & { listed?: readonly string[]; mayUseReserved?: boolean },
): string | undefined {
  const scope = { ...(params.poolId ? { poolId: params.poolId } : {}), ...(params.listed ? { listed: true } : {}) };
  const reserves = !params.mayUseReserved && resolvePlacementStrategy(params.cfg, scope) === "reserve";
  return reserves ? params.cfg?.auth?.placement?.reserve?.trim() : undefined;
}

/**
 * The plans a chat on `standIn` may go to: those it left, then the pool's others, since any of them ends the bill. None
 * when `standIn` stands in for none it left.
 */
export function plansToGoTo(
  params: Omit<Parameters<typeof standsInForPlan>[0], "plan"> & { left: readonly string[]; mayUseReserved?: boolean },
): string[] {
  const { store, provider, listed } = params;
  const now = params.now ?? Date.now();
  const left = params.left.filter((plan) => standsInForPlan({ ...params, now, plan }));
  if (left.length === 0) {
    return [];
  }
  const keptBack = keptBackAccount(params);
  const others = (listed ?? poolOrder({ ...params, now })).filter(
    (plan) =>
      plan !== keptBack &&
      !left.includes(plan) &&
      store.profiles[plan]?.provider === provider &&
      standsInForPlan({ ...params, now, plan }),
  );
  return [...left, ...others];
}

/**
 * The first of the plans with room that may take the chat, going by how the chat left it. With none, those whose reset
 * nobody states are tried in the background when that is due (`plan-try.ts`), for a later turn.
 */
export function openPlanOf(params: {
  cfg?: PlayerOneConfig;
  provider: string;
  modelId?: string;
  ready: readonly string[];
  plans: Record<string, PlanDeparture> | undefined;
  now?: number;
}): string | undefined {
  const { ready, plans, now = Date.now(), ...asked } = params;
  const { modelId } = asked;
  const open = ready.find((plan) => mayGoToPlan({ plans, plan, ...(modelId ? { modelId } : {}), now }));
  if (!open) {
    for (const profileId of ready) {
      const departure = plans?.[profileId];
      if (departure && departure.resetsAt === undefined) {
        tryPlanWhenDue({ ...asked, profileId, leftAt: departure.at, now });
      }
    }
  }
  return open;
}

/**
 * The plan accounts a new chat would have had before `placed`, which bills per use, but for a limit, a rest or another
 * passing fault. None when one of them could serve: `placed` then won on its room, and stands in for nobody.
 */
export function plansPassedOver(
  params: Omit<PlanQuestion, "now" | "deps"> & {
    placed: string;
    mayUseReserved?: boolean;
    now?: number;
    deps?: SessionPlacementDeps;
  },
): string[] {
  const { cfg, store, provider, modelId, poolId, placed, listed } = params;
  if (accountKindOfStoredProfile(store, placed, modelId) !== "api") {
    return [];
  }
  const question = { ...params, now: params.now ?? Date.now(), deps: params.deps ?? liveDeps(cfg) };
  const may =
    listed ??
    resolveAuthProfileOrder({
      cfg,
      store,
      provider,
      now: question.now,
      ...(modelId ? { modelId } : {}),
      ...(poolId ? { poolId } : {}),
      routableFor: "chat",
      // A plan behind a switched-off router is passed over like one at its limit: the chat goes to it once it is on.
      keepSwitchedOffRouters: true,
    });
  const keptBack = keptBackAccount(params);
  const order = listed ?? poolOrder(question);
  const plans = order.filter(
    (id) =>
      id !== placed &&
      id !== keptBack &&
      may.includes(id) &&
      store.profiles[id]?.provider === provider &&
      standsInForPlan({ ...params, now: question.now, standIn: placed, plan: id }),
  );
  return plans.some((id) => planCanServe(question, id)) ? [] : plans;
}

/** Notes on the row of a chat that starts on `placed` the plans it started in place of (`plansPassedOver`). */
export function noteStartedInPlaceOfPlan(entry: SessionEntry, params: Parameters<typeof plansPassedOver>[0]): void {
  const passedOver = plansPassedOver(params);
  const [from, ...others] = passedOver;
  const at = params.now ?? Date.now();
  const plans = plansStartedInPlaceOf(passedOver, at);
  if (from) {
    entry.authProfileMove = {
      from,
      to: params.placed,
      at,
      cause: "started_in_place",
      ...(plans ? { plans } : {}),
      ...(others.length > 0 ? { leftBefore: others.slice(0, 4) } : {}),
    };
  }
}

/** Puts the chat back on the plan account it left, on its row. Returns the account; undefined when nothing changed. */
export function returnToPlanAccount(params: {
  entry: SessionEntry;
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  modelId?: string;
  poolId?: string;
  /** The account a default or a rule names for the turn: a chat on it is where it is meant to be. */
  namedByRoute?: string;
  mayUseReserved?: boolean;
  now?: number;
  deps?: SessionPlacementDeps;
}): string | undefined {
  const { entry, cfg, store, provider, modelId, poolId } = params;
  const now = params.now ?? Date.now();
  const current = entry.authProfileOverride?.trim();
  if (!current || current === params.namedByRoute || providerKeepsOneAccount(provider)) {
    return undefined;
  }
  const left = accountsLeft(entry);
  const { mayUseReserved = entry.role === "manager" } = params;
  const named = params.namedByRoute ? { namedByRoute: params.namedByRoute } : {};
  const onPlan = plansToGoTo({
    cfg,
    store,
    provider,
    modelId,
    poolId,
    now,
    standIn: current,
    left,
    mayUseReserved,
    ...named,
  });
  if (onPlan.length === 0) {
    return undefined;
  }
  const deps = params.deps ?? liveDeps(cfg);
  const pool = poolId ? { poolId } : {};
  const model = modelId ? { modelId } : {};
  const order = resolveAuthProfileOrder({
    cfg,
    store,
    provider,
    now,
    ...model,
    ...pool,
    routableFor: "chat",
  });
  const refusing = modelId ? profilesRefusingModel({ provider, modelId, profileIds: onPlan, now }) : [];
  const question = { cfg, store, provider, ...model, ...pool, now, deps };
  const ready = onPlan.filter(
    (id) =>
      order.includes(id) &&
      store.profiles[id]?.provider === provider &&
      !refusing.includes(id) &&
      planCanServe(question, id),
  );
  const standing = standingAccountMove(entry);
  const back = openPlanOf({ cfg, provider, ...model, ready, plans: standing?.plans, now });
  if (!back) {
    return undefined;
  }
  noteFastModeAccount(entry, current, now);
  entry.authProfileOverride = back;
  entry.authProfileOverrideSource = "auto";
  entry.authProfileOverrideCompactionCount = entry.compactionCount ?? 0;
  const move = { from: current, to: back, at: now, cause: "back_to_plan" as const };
  entry.authProfileMove = chainAccountMove(standing, move);
  entry.updatedAt = now;
  return back;
}
