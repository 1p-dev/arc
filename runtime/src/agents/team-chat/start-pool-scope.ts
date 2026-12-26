/**
 * The pool a `teammate` start on a coding harness is checked on before its chat exists (`start-harness.ts`,
 * `tools/teammate-tool.ts`). One on Arc has its own (`arc-start-pool-scope.ts`).
 */

import { type HarnessPoolScope, resolveHarnessScopeForStart } from "../../gateway/harness-pool/effective-pool.js";
import { resolveProjectIdByIdOrName } from "../../projects/store.js";

function projectIdOf(project: string): string {
  try {
    return resolveProjectIdByIdOrName(project);
  } catch {
    return project;
  }
}

/**
 * A start that names its harness is checked on the pool its chat will be on: the one it takes over from its starter,
 * else the agent's own, as the spawn settles it. The entries of a routing rule are checked on the agent's own pool.
 * The spawn decides again before anything runs, so this check never says who pays. A pool the start names is the one
 * asked about, and `harness-start-named-pool.ts` refuses the start where another would pay.
 */
export function teammateStartPoolScope(params: {
  agentId: string;
  starterKey: string;
  /** The project the chat is filed under, by id or name. */
  project?: string;
  harnessNamed: boolean;
  /** The start's `poolId`. */
  poolId?: unknown;
}): HarnessPoolScope {
  const { agentId, starterKey, project } = params;
  const own = { agentId, ...(project ? { projectId: project } : {}) };
  const named = typeof params.poolId === "string" ? params.poolId.trim() : "";
  if (named) {
    return { ...own, sessionPoolId: named, sessionPoolAssignedBy: "operator" };
  }
  if (!params.harnessNamed || !starterKey) {
    return own;
  }
  try {
    return resolveHarnessScopeForStart({
      starterSessionKey: starterKey,
      agentId,
      ...(project ? { projectId: projectIdOf(project) } : {}),
    });
  } catch {
    return own;
  }
}
