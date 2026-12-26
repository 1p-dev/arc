import { CHAT_ROW_UNREADABLE_POOL_REFUSAL } from "../../canon/account-pools-unreadable.js";
import { loadConfig } from "../../config/config.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { readSessionProjectId } from "../../projects/pool-read.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { isAcpSessionKey } from "../../sessions/session-key-utils.js";
import { resolveActivePoolForContext, sessionRowPoolInput, type ActivePoolResolutionDeps } from "./active-pool.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "./pool-fence-seen.js";
import { type SessionRowPoolFields, sessionRowPoolInputStored } from "./session-pool-rule.js";
import { readSessionRowForSideWork } from "./session-row-for-side-work.js";

/**
 * The account pool a one-shot model run made for a chat pays from: the chat's own, as its turns resolve it (session,
 * agent, project, Default).
 *
 * A plugin tool that runs a model by itself (`llm-task`) makes no session of its own, so nothing told its run which
 * pool the calling chat is in, and it paid from Default whichever project the chat belonged to. The caller passes the
 * tool's `ctx.sessionKey`; the pool goes on the run as a hard fence, the way the chat titles' does
 * (`gateway/auto-title/titler.ts`).
 *
 * Returns undefined when the chat resolves to the Default Pool or no chat is named: the run then carries no pool, and
 * the fenced Default applies as before. Throws when the chat's own row, its project or its pools cannot be read, so the
 * run is refused, saying how to fix it, rather than moved to another pool.
 */
export function resolveSessionPoolIdForSideRun(
  params: { sessionKey?: string; agentId?: string },
  deps?: {
    readSessionPool?: (sessionKey: string) => SessionRowPoolFields | undefined;
    readSessionProjectId?: (sessionKey: string) => string | undefined;
    poolDeps?: ActivePoolResolutionDeps;
  },
): string | undefined {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey) {
    return undefined;
  }
  const agentId = params.agentId?.trim() || resolveAgentIdFromSessionKey(sessionKey);
  const entry = deps?.readSessionPool ? deps.readSessionPool(sessionKey) : readSessionPoolEntry(sessionKey, agentId);
  const projectId = (deps?.readSessionProjectId ?? readSessionProjectId)(sessionKey);
  const resolved = resolveActivePoolForContext(
    {
      // A coding-harness session reads its stored mark only (`rowPoolMarkStored`).
      ...(isAcpSessionKey(sessionKey) ? sessionRowPoolInputStored(entry) : sessionRowPoolInput(entry)),
      agentId,
      ...(projectId ? { projectId } : {}),
    },
    deps?.poolDeps,
  );
  if (resolved.storeUnavailableFenced) {
    throw new Error(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
  }
  return resolved.source === "default" ? undefined : resolved.poolId;
}

function readSessionPoolEntry(sessionKey: string, agentId: string): SessionRowPoolFields | undefined {
  const storePath = resolveStorePath(loadConfig().session?.store, { agentId });
  const read = readSessionRowForSideWork(storePath, sessionKey);
  if (read.state === "unreadable") {
    throw new Error(CHAT_ROW_UNREADABLE_POOL_REFUSAL);
  }
  const entry = read.row;
  // The lineage rides along so an older child chat's inherited pool is proved
  // (or stopped on an unreadable chain) by `sessionRowPoolInput`, as on a turn.
  return entry
    ? {
        poolId: entry.poolId,
        poolAssignedBy: entry.poolAssignedBy,
        ...(entry.poolInheritedFromOperator ? { poolInheritedFromOperator: true as const } : {}),
        sessionId: entry.sessionId,
        ...(entry.spawnedBy ? { spawnedBy: entry.spawnedBy } : {}),
        ...(entry.parentSessionKey ? { parentSessionKey: entry.parentSessionKey } : {}),
        // A restored chat never counts as old, and a harness row reads its stored mark only.
        ...(entry.importedAt !== undefined ? { importedAt: entry.importedAt } : {}),
        ...(entry.poolInheritedAt !== undefined ? { poolInheritedAt: entry.poolInheritedAt } : {}),
        ...(entry.acp ? { acp: entry.acp } : {}),
        ...(entry.sessionTarget ? { sessionTarget: entry.sessionTarget } : {}),
      }
    : undefined;
}
