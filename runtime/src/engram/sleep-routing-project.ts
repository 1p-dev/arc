/**
 * The project an Engram sleep run is routed as: the project of the Memory
 * Space it consolidates, so the sleep is paid from that project's pool.
 *
 * An Engram session itself always stays in Default Project (its membership and
 * access never change, `projects/store.ts`); this is a routing input only. The
 * pool then comes from the ordinary resolution (`resolveActivePoolForContext`),
 * the same one `routing simulate agentId=engram projectId=<p>` reports.
 *
 * Which project, by the kind of space:
 * - An agent's own space follows its owner's projects. An owner that is in
 *   projects by rule (primary, System or seeded agents) has no project of its
 *   own. An owner in exactly one non-Default project takes it. An owner in
 *   several works for all of them, so its space keeps the Default route.
 * - A shared space follows its project links. One non-Default link takes that
 *   project. Several whose pools agree take the first by id. Several whose
 *   pools differ are a misconfiguration and the sleep is refused rather than
 *   paid from Default.
 * - Anything else (no space, no project) keeps the Default route.
 */

import { resolveActivePoolForContext } from "../agents/routing/active-pool.js";
import { memorySpaceProjectAssociations } from "../knowledge/memory-space-projects.js";
import { getMemorySystem, type MemorySystemRow } from "../knowledge/memory-systems.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { MemorySpacePermanentFaultError } from "../memory-spaces/provider.js";
import { isRuleMemberAgent } from "../projects/store.js";
import { DEFAULT_PROJECT_ID, ENGRAM_AGENT_ID } from "../projects/types.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";

const log = createSubsystemLogger("engram");

export type EngramSleepProjectPool = { projectId: string; projectName: string; poolId: string };

export type EngramSleepRoutingProject =
  | { kind: "none"; slug?: string; reason: string }
  | { kind: "project"; slug: string; projectId: string }
  | { kind: "pools_differ"; slug: string; projects: EngramSleepProjectPool[] };

/** What decides a sleep's project: the space's kind, owner and projects. */
export type EngramSleepSpace = {
  slug: string;
  kind: "agent" | "shared";
  ownerAgentId: string | null;
  projects: ReadonlyArray<{ id: string; name: string }>;
};

export type EngramSleepRoutingDeps = {
  readSpace?: (slug: string) => Pick<MemorySystemRow, "memory_id" | "space_kind" | "owner_agent_id"> | null;
  spaceProjects?: (
    row: Pick<MemorySystemRow, "memory_id" | "space_kind" | "owner_agent_id">,
  ) => Array<{ id: string; name: string }>;
  isRuleMemberAgent?: (agentId: string) => boolean;
  projectPoolId?: (projectId: string) => string;
};

/** The space slug of an `agent:engram:sleep:<slug>:<queue-id>` key, or null. */
export function engramSleepSlugFromSessionKey(sessionKey: string | undefined): string | null {
  const parsed = parseAgentSessionKey(sessionKey);
  if (parsed?.agentId !== ENGRAM_AGENT_ID) {
    return null;
  }
  const parts = parsed.rest.split(":");
  if (parts.length !== 3 || parts[0] !== "sleep" || !parts[1] || !parts[2]) {
    return null;
  }
  return parts[1];
}

function defaultProjectPoolId(projectId: string): string {
  return resolveActivePoolForContext({ agentId: ENGRAM_AGENT_ID, projectId }).poolId;
}

/** The project a sleep of this space is routed as (rules at the top of this file). */
export function resolveEngramSpaceRoutingProject(
  space: EngramSleepSpace,
  deps: Pick<EngramSleepRoutingDeps, "isRuleMemberAgent" | "projectPoolId"> = {},
): EngramSleepRoutingProject {
  const { slug } = space;
  const projects = [...new Map(space.projects.map((project) => [project.id, project])).values()]
    .filter((project) => project.id !== DEFAULT_PROJECT_ID)
    .toSorted((left, right) => left.id.localeCompare(right.id));
  if (projects.length === 0) {
    return { kind: "none", slug, reason: "no_project" };
  }
  const ownerAgentId = space.kind === "agent" ? space.ownerAgentId?.trim() || null : null;
  if (space.kind === "agent") {
    if (!ownerAgentId) {
      return { kind: "none", slug, reason: "no_owner" };
    }
    if ((deps.isRuleMemberAgent ?? isRuleMemberAgent)(ownerAgentId)) {
      return { kind: "none", slug, reason: "owner_in_projects_by_rule" };
    }
    if (projects.length === 1) {
      return { kind: "project", slug, projectId: projects[0].id };
    }
    log.info(
      `evt=engram-sleep-route-shared-owner slug=${slug} owner=${ownerAgentId} projects=${projects.map((project) => project.id).join(",")} route=default`,
    );
    return { kind: "none", slug, reason: "owner_in_several_projects" };
  }
  if (projects.length === 1) {
    return { kind: "project", slug, projectId: projects[0].id };
  }
  const poolOf = deps.projectPoolId ?? defaultProjectPoolId;
  const pools = projects.map((project) => ({
    projectId: project.id,
    projectName: project.name,
    poolId: poolOf(project.id),
  }));
  if (new Set(pools.map((entry) => entry.poolId)).size === 1) {
    return { kind: "project", slug, projectId: pools[0].projectId };
  }
  return { kind: "pools_differ", slug, projects: pools };
}

/** The project a sleep session is routed as, read from its key's space. */
export function resolveEngramSleepRoutingProject(
  sessionKey: string | undefined,
  deps: EngramSleepRoutingDeps = {},
): EngramSleepRoutingProject {
  const slug = engramSleepSlugFromSessionKey(sessionKey);
  if (!slug) {
    return { kind: "none", reason: "not_a_sleep_session" };
  }
  const row = (deps.readSpace ?? getMemorySystem)(slug);
  if (!row) {
    return { kind: "none", slug, reason: "space_not_found" };
  }
  return resolveEngramSpaceRoutingProject(
    {
      slug,
      kind: row.space_kind === "agent" ? "agent" : "shared",
      ownerAgentId: row.owner_agent_id,
      projects: (deps.spaceProjects ?? memorySpaceProjectAssociations)(row),
    },
    deps,
  );
}

export function describeEngramSleepPoolsDiffer(result: Extract<EngramSleepRoutingProject, { kind: "pools_differ" }>): {
  logLine: string;
  reason: string;
  remediation: string;
} {
  const listed = result.projects.map((entry) => `${entry.projectName} (pool ${entry.poolId})`).join(", ");
  return {
    logLine: `evt=engram-sleep-refused-pools-differ slug=${result.slug} ${result.projects
      .map((entry) => `project=${entry.projectId} pool=${entry.poolId}`)
      .join(" ")}`,
    reason: `Memory Space ${JSON.stringify(result.slug)} is linked to projects that pay from different account pools: ${listed}. Engram cannot tell whose accounts its sleep should use, so it did not run it.`,
    remediation:
      "Link the Memory Space to one project, or put those projects on the same account pool, then turn Sleep back on for it. Its inbox waits; nothing is lost.",
  };
}

/**
 * The project a turn on this session is routed as. A sleep session is routed
 * as its space's project (above); every other session, and a sleep whose
 * space has none, as the project it is filed in. A sleep whose space's pools
 * differ throws: it is never paid from Default instead.
 */
export function routingProjectIdForSession(
  sessionKey: string,
  readSessionProjectId: (sessionKey: string) => string | undefined,
  deps?: EngramSleepRoutingDeps,
): string | undefined {
  if (engramSleepSlugFromSessionKey(sessionKey)) {
    const routing = resolveEngramSleepRoutingProject(sessionKey, deps);
    if (routing.kind === "project") {
      return routing.projectId;
    }
    if (routing.kind === "pools_differ") {
      const refusal = describeEngramSleepPoolsDiffer(routing);
      log.warn(refusal.logLine);
      throw new MemorySpacePermanentFaultError({
        category: "routing",
        code: "project_pools_differ",
        reason: refusal.reason,
        remediation: refusal.remediation,
      });
    }
  }
  try {
    return readSessionProjectId(sessionKey)?.trim() || undefined;
  } catch {
    return undefined;
  }
}
