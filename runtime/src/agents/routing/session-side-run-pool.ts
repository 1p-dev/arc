import { loadConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import type { SessionPoolAssignedBy } from "../../config/sessions/types.js";
import { getSessionProjectId } from "../../projects/store.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { resolveActivePoolForContext, type ActivePoolResolutionDeps } from "./active-pool.js";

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
 * the fenced Default applies as before. Throws when the chat's project cannot be read, so the run is refused rather
 * than moved to another pool.
 */
export function resolveSessionPoolIdForSideRun(
  params: { sessionKey?: string; agentId?: string },
  deps?: {
    readSessionPool?: (
      sessionKey: string,
    ) => { poolId?: string; poolAssignedBy?: SessionPoolAssignedBy; poolInheritedFromOperator?: true } | undefined;
    readSessionProjectId?: (sessionKey: string) => string;
    poolDeps?: ActivePoolResolutionDeps;
  },
): string | undefined {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey) {
    return undefined;
  }
  const agentId = params.agentId?.trim() || resolveAgentIdFromSessionKey(sessionKey);
  const entry = deps?.readSessionPool ? deps.readSessionPool(sessionKey) : readSessionPoolEntry(sessionKey, agentId);
  const projectId = (deps?.readSessionProjectId ?? getSessionProjectId)(sessionKey);
  const resolved = resolveActivePoolForContext(
    {
      ...(entry?.poolId ? { sessionPoolId: entry.poolId } : {}),
      ...(entry?.poolAssignedBy ? { sessionPoolAssignedBy: entry.poolAssignedBy } : {}),
      ...(entry?.poolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
      agentId,
      projectId,
    },
    deps?.poolDeps,
  );
  return resolved.source === "default" ? undefined : resolved.poolId;
}

function readSessionPoolEntry(
  sessionKey: string,
  agentId: string,
): { poolId?: string; poolAssignedBy?: SessionPoolAssignedBy; poolInheritedFromOperator?: true } | undefined {
  const storePath = resolveStorePath(loadConfig().session?.store, { agentId });
  const entry = SessionStore.get(storePath, sessionKey);
  return entry
    ? {
        poolId: entry.poolId,
        poolAssignedBy: entry.poolAssignedBy,
        ...(entry.poolInheritedFromOperator ? { poolInheritedFromOperator: true as const } : {}),
      }
    : undefined;
}
