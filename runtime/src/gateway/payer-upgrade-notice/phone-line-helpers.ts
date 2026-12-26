/**
 * Which pool paid for the helper chats a phone call starts, where the line or its call's project names one.
 *
 * Such a helper takes the call's pool over (`agents/routing/starter-pool-row.ts`). Before, it followed the caller's chat:
 * a pool on that chat, its agent's own pool, or the project's. The older answer is asked of the functions every other
 * chat's helpers still go by. Reads only.
 */

import {
  isChildCoveredByParentOperatorPool,
  resolveActivePoolForContext,
  resolveInheritedPoolIdToStore,
} from "../../agents/routing/active-pool.js";
import { normalizePoolRuleRef, rowPoolInheritedFromOperator } from "../../agents/routing/session-pool-rule.js";
import type { SessionEntry } from "../../config/sessions/types.js";

/** Helpers of calls that another pool paid for, and whose choice that pool was. */
export type CallHelperChange = {
  before: string;
  /** `callers-agent`: its pool paid for every agent's helpers. `helpers-agent`: for that agent's own helpers only. */
  by: "chat" | "callers-agent" | "helpers-agent" | "agents-without-pool" | "project";
  /** The agent whose own pool it was. */
  agentId?: string;
  /** The turns a helper's report starts in the caller's chat changed with it: only in a chat with no pool of its own. */
  reports: boolean;
};

type CallChat = { row: SessionEntry | undefined; agentId: string; projectId: string };

/** The pool a helper of this chat paid from; undefined when it can't be read, or no longer exists. */
function helperPoolBefore({ row, agentId, projectId }: CallChat, helperAgentId: string): string | undefined {
  const parent = {
    parentSessionPoolId: row?.poolId,
    parentSessionPoolAssignedBy: row?.poolAssignedBy,
    parentSessionPoolInheritedFromOperator: rowPoolInheritedFromOperator(row) ? (true as const) : undefined,
    parentSessionPoolCoversChildren: row?.poolCoversChildren,
    parentProjectId: projectId,
    childProjectId: projectId,
  };
  const poolId = resolveInheritedPoolIdToStore({ ...parent, parentAgentId: agentId, childAgentId: helperAgentId });
  const pays = resolveActivePoolForContext({
    ...(poolId ? { sessionPoolId: poolId, sessionPoolAssignedBy: "inherited" as const } : {}),
    ...(isChildCoveredByParentOperatorPool({ ...parent, poolId })
      ? { sessionPoolInheritedFromOperator: true as const }
      : {}),
    agentId: helperAgentId,
    projectId,
  });
  return pays.exists && !pays.storeUnavailableFenced ? pays.poolId : undefined;
}

/**
 * What changed for the helpers of calls in this chat, now paid by `now`. `agentPools` are the agents' own pools, and
 * `agentWithoutPool` stands for every other agent that has none: where the project has no pools set, the calls' agent's
 * own pool paid for its own helpers only.
 */
export function callHelperChanges(
  chat: CallChat,
  now: string,
  agentPools: Readonly<Record<string, string>>,
  agentWithoutPool?: string,
): CallHelperChange[] {
  const chatPool = normalizePoolRuleRef(chat.row?.poolId);
  const ownPool = (agentId: string) => normalizePoolRuleRef(agentPools[agentId]);
  const helperAgents = [chat.agentId, ...Object.keys(agentPools), ...(agentWithoutPool ? [agentWithoutPool] : [])];
  const paidBefore = new Map(helperAgents.map((id) => [id, helperPoolBefore(chat, id)]));
  const callersBefore = paidBefore.get(chat.agentId);
  // A pool the chat or its agent passes on pays for every agent's helpers alike.
  const sameForAll = [...paidBefore.values()].every((before) => before === callersBefore);
  const changes = [...paidBefore].flatMap(([helperAgentId, before]): CallHelperChange[] => {
    if (!before || before === now) {
      return [];
    }
    // A report's turn runs in the caller's chat, so it was paid as the calls' agent's own helpers were.
    const reports = helperAgentId === chat.agentId && !chatPool;
    if (sameForAll && chatPool === before && chat.row?.poolCoversChildren !== false) {
      return [{ before, by: "chat", reports: false }];
    }
    if (sameForAll && ownPool(chat.agentId) === before) {
      return [{ before, by: "callers-agent", agentId: chat.agentId, reports }];
    }
    if (ownPool(helperAgentId) === before) {
      return [{ before, by: "helpers-agent", agentId: helperAgentId, reports }];
    }
    return helperAgentId === agentWithoutPool && before !== callersBefore
      ? [{ before, by: "agents-without-pool", reports: false }]
      : [{ before, by: "project", reports }];
  });
  return mergeHelperChanges(changes);
}

/** One of each, whichever chat or helper showed it. */
export function mergeHelperChanges(changes: CallHelperChange[]): CallHelperChange[] {
  const merged = new Map<string, CallHelperChange>();
  for (const change of changes) {
    const key = `${change.by}\u0000${change.before}\u0000${change.agentId ?? ""}`;
    merged.set(key, { ...change, reports: change.reports || merged.get(key)?.reports === true });
  }
  return [...merged.values()];
}
