import { resolveSessionEntryByKey } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { getSessionProjectId } from "../../projects/store.js";
import { resolveActivePoolForContext, type ActivePoolResolutionDeps } from "./active-pool.js";

/**
 * Re-read a session's active account pool mid-turn (T-1212).
 *
 * Called when a running turn resumes after a mid-turn `ModelSwitchRequest`: if
 * the agent reassigned its session pool before switching models (for example
 * `routing(action="assign_pool", scope="session")` followed by
 * `models(action="switch")`), an O(1) point-read picks up the updated `poolId`
 * from `sessions.db` so the fallback walk and resumed attempt use the live pool
 * instead of the stale turn-start snapshot.
 */
export function resolveLiveSessionPoolId(
  params: {
    storePath?: string;
    sessionKey?: string;
    agentId?: string;
    projectId?: string;
    fallbackPoolId?: string;
    fallbackEntry?: SessionEntry;
  },
  deps?: {
    readSessionEntry?: (storePath: string, sessionKey: string) => SessionEntry | undefined;
    readSessionProjectId?: (sessionKey: string) => string | undefined;
    poolDeps?: ActivePoolResolutionDeps;
  },
): string | undefined {
  const sessionKey = params.sessionKey?.trim();
  const storePath = params.storePath?.trim();
  if (!sessionKey) {
    return params.fallbackPoolId;
  }

  let freshEntry: SessionEntry | undefined;
  if (storePath) {
    try {
      freshEntry = deps?.readSessionEntry
        ? deps.readSessionEntry(storePath, sessionKey)
        : resolveSessionEntryByKey(storePath, sessionKey)?.entry;
    } catch {
      // Fall back to the last known snapshot when the session store cannot be read.
    }
  }

  const entry = freshEntry ?? params.fallbackEntry;
  if (!freshEntry && !entry?.poolId) {
    return params.fallbackPoolId;
  }

  const projectId =
    params.projectId?.trim() ||
    (() => {
      try {
        const readProject = deps?.readSessionProjectId ?? getSessionProjectId;
        return readProject(sessionKey)?.trim() || undefined;
      } catch {
        return undefined;
      }
    })();

  return resolveActivePoolForContext(
    {
      sessionPoolId: entry?.poolId,
      sessionPoolAssignedBy: entry?.poolAssignedBy,
      agentId: params.agentId,
      projectId,
    },
    deps?.poolDeps,
  ).poolId;
}
