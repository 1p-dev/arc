/**
 * One owner for unprojected FTS5 workspace scoping across `context_search` and
 * `search_query`.
 *
 * Projected chats keep their existing project-membership rule. When a search
 * runs without a project (`projectScope === undefined`):
 * - Operator surfaces (`callerPolicy.kind === "operator"`) stay unrestricted.
 * - Full-local non-public agents on an owner-sent turn (`senderIsOwner === true`
 *   and not an outside turn under `isOutsideTurnForGate`) keep unscoped search
 *   (Frank's "confirm, don't lock down" rule).
 * - Imported/outside agents (`principal === "none"`) get an empty workspace set.
 * - Sandboxed/jailed agents (and unreadable agent registries failing closed)
 *   and public-profile agents get only their own workspace plus explicit
 *   `sandbox_workspace_shares` rows (Decision D-634b32f2efb0, matching
 *   `context-sources/service.ts`).
 * - Any non-owner-sent or outside turn on a local agent gets only global
 *   standalone workspaces plus the caller's own workspace.
 */

import { resolveAgentProfileId } from "../agents/agent-profiles/resolve.js";
import {
  isAgentJailed,
  readAgentJailStatus,
  resolveAgentLocalResourcePrincipal,
} from "../agents/policy/local-resource-principal.js";
import { isOutsideTurnForGate } from "../agents/tools/policy/outside-turn-gate.js";
import type { ContextSourceProjectResourceScope } from "../context-sources/service.js";
import { listSharesForAgent } from "../workspaces/sandbox.js";
import type { ContextSearchCallerPolicy } from "./sources/types.js";

function readSandboxShareIds(agentId: string): string[] {
  try {
    return listSharesForAgent(agentId)
      .map((share) => share.workspaceId)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
  } catch {
    return [];
  }
}

function isPublicAgentProfile(agentId: string): boolean {
  try {
    return resolveAgentProfileId(agentId) === "public";
  } catch {
    return false;
  }
}

/**
 * Resolve the authorised workspace id set for an unprojected FTS5 query, or
 * `undefined` when the caller keeps unrestricted unprojected workspace search.
 */
export function resolveUnprojectedAllowedWorkspaceIds(params: {
  agentId: string;
  resourceScope: Pick<ContextSourceProjectResourceScope, "workspaceConnections" | "ownedWorkspaceIds">;
  callerPolicy: ContextSearchCallerPolicy;
}): ReadonlySet<string> | undefined {
  if (params.callerPolicy.kind === "operator") {
    return undefined;
  }

  const principal = resolveAgentLocalResourcePrincipal(params.agentId);
  if (principal === "none") {
    return new Set<string>();
  }

  const jailed = principal === "sandboxed" || isAgentJailed(params.agentId);
  if (jailed) {
    const allowed = new Set<string>(params.resourceScope.ownedWorkspaceIds ?? []);
    // Only grant explicit sandbox shares when positively jailed (never on an unreadable registry guess).
    if (principal === "sandboxed" || readAgentJailStatus(params.agentId) === "jailed") {
      for (const workspaceId of readSandboxShareIds(params.agentId)) {
        allowed.add(workspaceId);
      }
    }
    return allowed;
  }

  if (isPublicAgentProfile(params.agentId)) {
    const allowed = new Set<string>(params.resourceScope.ownedWorkspaceIds ?? []);
    for (const workspaceId of readSandboxShareIds(params.agentId)) {
      allowed.add(workspaceId);
    }
    return allowed;
  }

  const runId = params.callerPolicy.kind === "agent" ? params.callerPolicy.runId?.trim() : undefined;
  const isOwnerTurn =
    params.callerPolicy.kind === "agent" &&
    params.callerPolicy.senderIsOwner === true &&
    !(runId && isOutsideTurnForGate({ runId }));
  if (isOwnerTurn) {
    return undefined;
  }

  return new Set<string>([
    ...(params.resourceScope.workspaceConnections?.keys() ?? []),
    ...(params.resourceScope.ownedWorkspaceIds ?? []),
  ]);
}

/**
 * Runtime-side post-filter guarantee beside the indexer's SQL push-down: drops
 * any `workspace_file` hit whose `workspace_id` is absent or outside `allowedWorkspaceIds`.
 */
export function filterUnprojectedWorkspaceHits<T extends Record<string, unknown>>(
  hits: T[],
  allowedWorkspaceIds: ReadonlySet<string> | undefined,
): T[] {
  if (allowedWorkspaceIds === undefined) {
    return hits;
  }
  return hits.filter(
    (hit) =>
      hit.type !== "workspace_file" ||
      (typeof hit.workspace_id === "string" && allowedWorkspaceIds.has(hit.workspace_id)),
  );
}
