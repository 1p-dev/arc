/**
 * The pool a session's turn pays from, read as the chat reads it: the session's own pool (explicit, or inherited from
 * its parent), the agent's, the project's, then Default Pool (`active-pool.ts`). The one reader for work that holds a
 * session but not its run: a helper job's choice of model (`helper-model.runtime.ts`), and the turn context a side
 * call is paid under (`turn-use-context-of-run.ts`).
 *
 * Light on purpose: the session store, the project reader and the pool resolver only, so the turn-context reader can
 * import it without the router or the judge service.
 */

import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import type { SessionPoolAssignedBy } from "../../config/sessions/types.js";
import { readSessionProjectId } from "../../projects/pool-read.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { type ResolvedActivePool, type ResolvedPoolRef, resolveActivePoolForContext } from "./active-pool.js";
import { UNREADABLE_ACCOUNT_POOL_ID } from "./pools-store.js";

export type SessionPoolScopeInput = {
  agentId: string;
  sessionKey?: string;
  config?: PlayerOneConfig;
  /** Internal-only already-resolved pool for this turn/run; looked up directly without re-judging. */
  resolvedPool?: ResolvedPoolRef;
  /** An explicit pool, as an operator's assignment: it wins over the session's row. */
  poolId?: string;
  /** The project, when the caller holds it; else the session's own. */
  projectId?: string;
};

/**
 * The pool the session's chat resolves, and its project. `resolved.source` says which tier chose it, so a caller that
 * treats Default as "nothing assigned" (a helper job's chooser) can still see it.
 */
export function resolveSessionPoolScope(ctx: SessionPoolScopeInput): {
  resolved: ResolvedActivePool;
  projectId?: string;
} {
  const projectId = ctx.projectId ?? (ctx.sessionKey ? readSessionProjectId(ctx.sessionKey) : undefined);
  if (ctx.resolvedPool) {
    const resolved = resolveActivePoolForContext({
      resolvedPool: ctx.resolvedPool,
      agentId: ctx.agentId,
      ...(projectId ? { projectId } : {}),
    });
    return { resolved, ...(projectId ? { projectId } : {}) };
  }
  let sessionPoolId = ctx.poolId?.trim() || undefined;
  let sessionPoolAssignedBy: SessionPoolAssignedBy | undefined = sessionPoolId ? "operator" : undefined;
  let sessionPoolInheritedFromOperator: true | undefined;
  if (!sessionPoolId && ctx.sessionKey) {
    try {
      const cfg = ctx.config ?? loadConfig();
      const storePath = resolveStorePath(cfg.session?.store, { agentId: ctx.agentId });
      const entry = SessionStore.get(storePath, ctx.sessionKey);
      if (entry?.poolId) {
        sessionPoolId = entry.poolId;
        sessionPoolAssignedBy = entry.poolAssignedBy;
        sessionPoolInheritedFromOperator = entry.poolInheritedFromOperator === true ? true : undefined;
      }
    } catch {
      // Session store unavailable (e.g. unit tests with minimal config): continue with agent/project pool resolution.
    }
  }
  const resolved = resolveActivePoolForContext({
    ...(sessionPoolId ? { sessionPoolId } : {}),
    ...(sessionPoolAssignedBy ? { sessionPoolAssignedBy } : {}),
    ...(sessionPoolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
    agentId: ctx.agentId,
    ...(projectId ? { projectId } : {}),
  });
  return { resolved, ...(projectId ? { projectId } : {}) };
}

/**
 * The pool id a turn of this session pays from, as a value a turn context carries: `"default"` for Default Pool,
 * `UNREADABLE_ACCOUNT_POOL_ID` when the answer cannot be read at all, which refuses every stored account rather than
 * moving the payer into another pool (an absent pool never means "any pool"). `undefined` only for no session.
 */
export function resolveTurnPoolIdOfSession(params: {
  sessionKey: string | undefined;
  agentId?: string;
  config?: PlayerOneConfig;
}): string | undefined {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey) {
    return undefined;
  }
  try {
    const { resolved } = resolveSessionPoolScope({
      agentId: params.agentId?.trim() || resolveAgentIdFromSessionKey(sessionKey),
      sessionKey,
      ...(params.config ? { config: params.config } : {}),
    });
    return resolved.poolId;
  } catch {
    return UNREADABLE_ACCOUNT_POOL_ID;
  }
}
