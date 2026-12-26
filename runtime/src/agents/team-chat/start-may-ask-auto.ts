/**
 * Whether a `teammate` start of an ordinary agent may ask Auto before its place is settled. The ask spends a call on the
 * new chat's pool, and the start's own gates run later (`runtime.ts`, `start-harness.ts`). So what would refuse the
 * start, or put it on a card, is asked here first: a start that isn't open to its caller spends nothing. It decides only
 * the ask and never the start, whose gates stay where they are.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { getProject, getSessionProjectId } from "../../projects/store.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { teamChatTurnChain } from "../../sessions/team-chat-turn-chain.js";
import { normalizeTeamChatCausalChain, teamChatHopLimitReached } from "../../sessions/team-chat.js";
import { phoneLineCallPool } from "../../voice/phone-line-calls.js";
import { resolveAgentProjectScope } from "../agent-project-scope.js";
import { checkCrossPayerPoolAccess, isChildCoveredByParentOperatorPool } from "../routing/active-pool.js";
import { normalizeAccountPoolId, readAccountPool } from "../routing/pools-store.js";
import { rowPoolInheritedFromOperator } from "../routing/session-pool-rule.js";
import { type StarterPoolRow, starterPoolRow } from "../routing/starter-pool-row.js";
import { hasPoolSpawnGrant } from "../routing/store.js";
import { startParentKey } from "./arc-start-pool-scope.js";
import { readStartProject } from "./start-project.js";
import {
  type AgentChatRuntimeOptions,
  checkAgentChatRequesterAccess,
  resolveAgentChatTarget,
  resolveAgentChatToolContext,
} from "./target.js";

export async function startMayAskAuto(params: {
  agentId: string;
  cfg: PlayerOneConfig;
  /** The start's own arguments: `project`, `poolId`, `auto` and `effort` are read. */
  args: Record<string, unknown>;
  options?: AgentChatRuntimeOptions;
}): Promise<boolean> {
  const { args, options, cfg } = params;
  // Auto chooses the effort too: the start refuses one named beside it.
  if (args.auto === true && typeof args.effort === "string" && args.effort.trim()) {
    return false;
  }
  try {
    const context = resolveAgentChatToolContext({ ...options, config: cfg });
    const starterKey = context.requesterSessionKey;
    const chain = teamChatTurnChain(starterKey, normalizeTeamChatCausalChain(options?.teamChatChain));
    if (!checkAgentChatRequesterAccess(context).ok || teamChatHopLimitReached(chain)) {
      return false;
    }
    const { agentId } = params;
    if (!(await resolveAgentChatTarget({ context, agentId, isProspectiveNewChild: true })).ok) {
      return false;
    }
    const filing = readStartProject({ raw: args.project, starterKey, targetAgentId: agentId });
    if (!filing.ok) {
      return false;
    }
    const roster = () =>
      resolveAgentProjectScope({ cfg, requesterSessionKey: starterKey, requesterAgentId: context.requesterAgentId });
    if (!filing.projectId && !roster().agentIds.has(normalizeAgentId(agentId))) {
      return false;
    }
    const namedPool = typeof args.poolId === "string" ? args.poolId.trim() : "";
    const linePoolId = phoneLineCallPool(starterKey);
    if (!namedPool && !linePoolId) {
      return true;
    }
    // On a label taken over from an ended session, that session's manager is the one whose pool or grant counts.
    const plannedParentKey = await startParentKey(
      { agentId, starterKey, cfg, args, ...(options ? { options } : {}) },
      starterKey,
    );
    // What a phone line's call starts is paid by the call's pool. The start refuses another pool, and a position under
    // another manager (`runtime.ts`, `runtime-thread.ts`).
    if (linePoolId) {
      const ownKeys = [starterKey, context.loadSessionEntry(starterKey).canonicalKey];
      if (!ownKeys.includes(plannedParentKey) || (namedPool && normalizeAccountPoolId(namedPool) !== linePoolId)) {
        return false;
      }
    }
    if (!namedPool) {
      return true;
    }
    const parentKey = linePoolId ? starterKey : plannedParentKey;
    const projectId = filing.projectId ?? getSessionProjectId(starterKey)?.trim();
    const parent = starterPoolRow({ sessionKey: parentKey, row: context.loadSessionEntry(parentKey).entry });
    return namedPoolIsOpen({ raw: namedPool, parentKey, projectId, parent });
  } catch {
    // What can't be read now is left to the start, which refuses by itself.
    return false;
  }
}

/** A pool the project's agents may use, one the operator picked for the parent and its chats, or one approved here. */
function namedPoolIsOpen(params: {
  raw: string;
  parentKey: string;
  projectId: string | undefined;
  parent: StarterPoolRow | undefined;
}): boolean {
  const { parentKey, projectId, parent } = params;
  const poolId = normalizeAccountPoolId(params.raw);
  const requestedPool = readAccountPool(poolId);
  if (!requestedPool) {
    return false;
  }
  const project = projectId ? getProject(projectId) : null;
  const access = checkCrossPayerPoolAccess({ requestedPool, project });
  const covered = isChildCoveredByParentOperatorPool({
    poolId,
    parentSessionPoolId: parent?.poolId,
    parentSessionPoolAssignedBy: parent?.poolAssignedBy,
    parentSessionPoolInheritedFromOperator: rowPoolInheritedFromOperator(parent) ? (true as const) : undefined,
    parentSessionPoolCoversChildren: parent?.poolCoversChildren,
    parentProjectId: getSessionProjectId(parentKey)?.trim(),
    childProjectId: projectId,
  });
  return access.allowed || covered || hasPoolSpawnGrant(parentKey, poolId, access.projectId);
}
