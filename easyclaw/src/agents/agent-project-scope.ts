import type { OpenClawConfig } from "../config/config.js";
import { getSessionProjectId, projectMembershipSet } from "../projects/store.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { listAgentIds } from "./agent-scope.js";

export type AgentProjectScopeDependencies = {
  getSessionProjectId: typeof getSessionProjectId;
  projectMembershipSet: typeof projectMembershipSet;
};

/**
 * Resolve the Easy agents that both exist and belong to the requester's Project.
 *
 * Registration comes only from composed `agents.list`; Project links narrow that
 * roster but can never manufacture an agent. The requester remains available to
 * itself so a missing historical Project link cannot break same-agent work.
 */
export function resolveAgentProjectScope(
  params: {
    cfg: OpenClawConfig;
    requesterSessionKey: string;
    requesterAgentId: string;
  },
  dependencies: Partial<AgentProjectScopeDependencies> = {},
): { projectId: string; agentIds: Set<string> } {
  const projectId = (dependencies.getSessionProjectId ?? getSessionProjectId)(
    params.requesterSessionKey,
  );
  const registeredIds = new Set(listAgentIds(params.cfg));
  const memberIds = new Set(
    Array.from((dependencies.projectMembershipSet ?? projectMembershipSet)(projectId, "agent")).map(
      (id) => normalizeAgentId(id),
    ),
  );
  const agentIds = new Set(Array.from(registeredIds).filter((id) => memberIds.has(id)));
  const requesterAgentId = normalizeAgentId(params.requesterAgentId);
  if (registeredIds.has(requesterAgentId)) {
    agentIds.add(requesterAgentId);
  }
  return { projectId, agentIds };
}
