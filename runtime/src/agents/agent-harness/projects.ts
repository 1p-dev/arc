/**
 * The seeded harness agents, `claude` and `codex` (`seeded.ts`), are in every
 * project, the way General is (Frank, 21 Nov 2026): a new project starts with
 * the ones the instance has (`createProject`, through `seeded-here.ts`, so an
 * ordinary agent that holds one of the ids is not added), and each joins
 * every project there is once, when it is first seeded (`seed.ts`), or, on an
 * instance that had them before this build, by the one-time step
 * `migrations/2026-11-21-seeded-harness-agents-in-projects.ts`. Nothing joins
 * them again, so a project that removes one keeps it out.
 *
 * PLAIN MEMBERSHIP, NO MORE. The link is an ordinary one with `use` access,
 * as any member's is (`linkEntity`), never `manage`. Being in a project gives
 * a harness agent the project's shared Workspaces and Memory Spaces through
 * Arc's MCP tools, which enforce their access (Frank, 22 Nov 2026, on review
 * M2: "yes (but they'd get it via MCP)"), a place on its roster,
 * and a read of its connections and Fold sources. It does not let it change
 * them: `context_connections` and `fold_sources` let a harness agent change a
 * project only through a `manage` link (`agents/harness-permissions/projects.ts`,
 * security review H1; for an ordinary agent, membership alone is that right).
 * It gives no Vault grant (a project-wide or all-agents grant never reaches a
 * harness, `vault/policy.ts`), no team place (`teams/eligibility.ts`), and
 * changes nobody's right to start or message it (`agents/harness-permissions/`).
 * Harness agents people make are not joined.
 *
 * A KNOWN LIMIT. On Arc's own installation no sandbox runs, so a harness's own
 * shell can reach the folders inside the container directly, whatever its
 * membership; the access above is what Arc's tools give it.
 */

import { linkEntity, listProjects, listProjectsForEntity } from "../../projects/store.js";

/** The projects the agent is not a member of. */
export function projectsWithoutAgent(agentId: string): string[] {
  const member = new Set(listProjectsForEntity("agent", agentId).map((project) => project.id));
  return listProjects()
    .map((project) => project.id)
    .filter((projectId) => !member.has(projectId));
}

/** Make the agent a member of every project it is not in; the number of projects it joined. */
export function joinEveryProject(agentId: string): number {
  const missing = projectsWithoutAgent(agentId);
  if (missing.length > 0) {
    linkEntity("agent", agentId, missing);
  }
  return missing.length;
}
