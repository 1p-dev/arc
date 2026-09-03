/**
 * Project membership for search hits.
 *
 * One snapshot of the entities a project contains (agents, Workspaces, jobs,
 * chats) and the filter that keeps an FTS5 result page inside it. Split out of
 * `rpc/search-events.ts` so the policy is reachable without the RPC
 * registration around it: `tools/context-search.ts` binds both, and
 * `ProjectContextSearchScope` is this type widened with the source and Memory
 * edges. Bodies are verbatim.
 */

export type ProjectSearchMembership = {
  agents: Set<string>;
  workspaces: Set<string>;
  jobs: Set<string>;
  sessions: Set<string>;
};

function hitString(hit: Record<string, unknown>, key: string): string {
  return typeof hit[key] === "string" ? (hit[key] as string) : "";
}

export function filterSearchHitsForProject(
  hits: Array<Record<string, unknown>>,
  membership: ProjectSearchMembership,
): Array<Record<string, unknown>> {
  return hits.filter((hit) => {
    switch (hitString(hit, "type")) {
      case "job":
      case "task":
        return membership.jobs.has(hitString(hit, "job_id"));
      case "workspace_file":
        return membership.workspaces.has(hitString(hit, "workspace_id"));
      case "agent":
        return membership.agents.has(hitString(hit, "agent_id") || hitString(hit, "source_id"));
      case "session":
      case "session_message":
      case "compaction_report":
        return membership.sessions.has(hitString(hit, "session_key"));
      case "skill":
        return true;
      default:
        return false;
    }
  });
}
