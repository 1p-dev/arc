import { resolveRunRoute, type RunModelChoice } from "../../agents/agent-scope.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { FailoverError } from "../../agents/failover-error.js";
import { modelKey } from "../../agents/model-key.js";
import {
  formatRemovedQueuedAccountRefusal,
  REMOVED_ACCOUNT_ERROR_CODE,
  removedAccountRecordIfSingleStore,
} from "../../agents/routing/removed-account-refusal.js";
import { wasRemovedInArc } from "../../agents/routing/removed-accounts.js";
import { inPool, routeAccounts } from "../../agents/routing/route-accounts.js";
import { readSessionProjectId } from "../../projects/pool-read.js";
import type { FollowupRun } from "./queue/types.js";

type WalkAccounts = {
  primaryAllowedProfileIds?: readonly string[];
  primaryAllowedInOrder?: true;
  primaryRouteProfileId?: string;
  /** What follows the first model. Undefined: read from the route. */
  fallbacks?: string[];
};

/** What the run's route is read for as it starts: the message's channel and surface, and the project its chat is in now. */
export function routedAsNow(run: FollowupRun["run"]): RunModelChoice["routedAs"] {
  return { ...run.routedAs, projectId: run.sessionKey ? readSessionProjectId(run.sessionKey) : undefined };
}

/** The rule that chose the run's model. None for a model picked for the chat or set for its channel. */
export function ruleOfRun(run: FollowupRun["run"]): string | undefined {
  const route = run.attemptThinking?.route;
  return route?.source === "rule" && !run.pickedModel && !run.configuredModel ? route.matchedRuleId : undefined;
}

function removedAccountStop(run: FollowupRun["run"], message: string): FailoverError {
  return new FailoverError(message, {
    reason: "no_usable_account",
    code: REMOVED_ACCOUNT_ERROR_CODE,
    provider: run.provider,
    model: run.model,
  });
}

/**
 * The accounts a run's walk may use for its first model, read as the run starts. Where the route names an account and
 * still leads with the run's model, they come from the route as it is now; otherwise from the run as it was queued.
 *
 * Throws when the route stops on a removed account, with the route's own reason, as a message that arrives now is told.
 * Throws too when the account the route named was removed in Arc and the route now names none for the run's model: it
 * left the model, or lists it without an account. The chat's own account alone may answer there, while it is stored
 * and in the run's pool: when it can't, the turn stops. A route that names another account for the model runs on that one. A model set for the channel or
 * for heartbeats doesn't come from the route, so neither stops it.
 */
export function resolveRunAccounts(
  run: FollowupRun["run"],
  pool: Pick<FollowupRun["run"], "resolvedPool" | "poolId"> = run,
): WalkAccounts {
  const queued = run.primaryAllowedProfileIds ? { primaryAllowedProfileIds: run.primaryAllowedProfileIds } : {};
  if (!run.routeAccount) {
    return queued;
  }
  const route = resolveRunRoute({
    cfg: run.config,
    agentId: run.agentId,
    sessionKey: run.sessionKey,
    routedAs: routedAsNow(run),
    ...(pool.resolvedPool ? { resolvedPool: pool.resolvedPool } : pool.poolId ? { poolId: pool.poolId } : {}),
  });
  if (route.source === "none" && route.removedAccountRefused && !run.configuredModel) {
    throw removedAccountStop(run, route.reason);
  }
  const store = ensureAuthProfileStore(run.agentDir, { allowKeychainPrompt: false });
  const { named, own } = run.routeAccount;
  const removedInArc = (profileId: string) => {
    const record = removedAccountRecordIfSingleStore(profileId, (id) => Boolean(store.profiles[id]));
    return wasRemovedInArc(record) ? record : undefined;
  };
  const leadsWithRunModel =
    route.source !== "none" &&
    modelKey(route.primary.provider, route.primary.model) === modelKey(run.provider, run.model);
  const accounts = leadsWithRunModel
    ? routeAccounts({
        cfg: run.config,
        store,
        route,
        ...(route.poolId ? { poolId: route.poolId } : {}),
        // Removed since, it holds no place before the account the route names now. One a person picked stops in the walk.
        ...(own && !removedInArc(own) ? { own } : {}),
      })
    : undefined;
  if (accounts) {
    return {
      primaryAllowedProfileIds: accounts.order,
      ...(accounts.inOrder ? { primaryAllowedInOrder: true as const } : {}),
      // A model set for the channel or for heartbeats isn't the route's: the route's account doesn't stop it.
      ...(run.configuredModel ? {} : { primaryRouteProfileId: route.primaryProfileId }),
      fallbacks: accounts.next,
    };
  }
  const removed = run.configuredModel ? undefined : removedInArc(named);
  const ownServes = own && store.profiles[own] && inPool(own, pool.resolvedPool?.poolId ?? pool.poolId);
  if (removed && !ownServes) {
    throw removedAccountStop(run, formatRemovedQueuedAccountRefusal(removed));
  }
  if (removed && own) {
    // Named as removed, so the walk asks this account alone, without its router's others.
    return { primaryAllowedProfileIds: [own], primaryRouteProfileId: named, fallbacks: [] };
  }
  return queued;
}
