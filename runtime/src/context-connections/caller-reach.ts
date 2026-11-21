import type { ContextConnectionsServiceDependencies } from "./service.js";
import type { ContextConnectionLinkPolicy, ContextConnectionsValidationIssue } from "./types.js";

/**
 * What an agent may link into a project: a shared Memory Space or Workspace it already reaches, through a project it
 * belongs to or a global link, and at no more than the access it reaches it with (#159). Without this, a member of
 * any project linked any Workspace or Memory Space into it with `manage` by its id, and every agent there could then
 * read, write and delete in a resource it had never been given. The operator's own pages are not asked: they are where
 * a resource is first connected.
 */

const ACCESS_RANK: Readonly<Record<ContextConnectionLinkPolicy, number>> = { use: 1, manage: 2 };

type ReachDeps = Pick<
  ContextConnectionsServiceDependencies,
  "listProjectsForEntity" | "listProjectLinks" | "getGlobalResourceLink"
>;

/** One refusal per resource the caller does not reach at `linkPolicy`; none when it reaches them all. */
export async function unreachableResourceIssues(params: {
  deps: ReachDeps;
  callerAgentId: string;
  entityType: "memory" | "workspace";
  entityIds: readonly string[];
  linkPolicy: ContextConnectionLinkPolicy;
}): Promise<ContextConnectionsValidationIssue[]> {
  const { deps, callerAgentId, entityType, entityIds, linkPolicy } = params;
  if (entityIds.length === 0) {
    return [];
  }
  const reached = new Map<string, number>();
  for (const project of await deps.listProjectsForEntity("agent", callerAgentId)) {
    for (const link of await deps.listProjectLinks(project.id, entityType)) {
      reached.set(link.entityId, Math.max(reached.get(link.entityId) ?? 0, ACCESS_RANK[link.access]));
    }
  }
  const issues: ContextConnectionsValidationIssue[] = [];
  for (const entityId of entityIds) {
    const global = await deps.getGlobalResourceLink(entityType, entityId);
    const rank = Math.max(reached.get(entityId) ?? 0, global.enabled ? ACCESS_RANK[global.linkPolicy] : 0);
    if (rank >= ACCESS_RANK[linkPolicy]) {
      continue;
    }
    const noun = entityType === "memory" ? "Memory Space" : "Workspace";
    const has = rank === 0 ? "does not reach it" : "reaches it with use only";
    issues.push({
      code: "resource_not_reachable",
      message: `${callerAgentId} cannot link the ${noun} ${JSON.stringify(entityId)} with ${linkPolicy}: it ${has} through its projects. Ask the operator to connect it on the Project page, or an agent that manages it to link it.`,
      entityType,
      entityId,
      agentId: callerAgentId,
      ...(entityType === "memory" ? { memoryId: entityId } : {}),
    });
  }
  return issues;
}
