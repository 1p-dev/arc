/**
 * The project an Engram sleep run is routed as: the project of the Memory
 * Space it consolidates, so the sleep is paid from that project's pool.
 *
 * An Engram session itself always stays in Default Project (its membership and
 * access never change, `projects/store.ts`); this is a routing input only. The
 * pool then comes from the ordinary resolution (`resolveActivePoolForContext`),
 * the same one `routing simulate agentId=engram projectId=<p>` reports.
 *
 * Which project is the shared rule for every space's background calls
 * (`knowledge/memory-space-routing-project.ts`). Engram's own part: a shared
 * space whose linked projects' pools differ is a misconfiguration, and the
 * sleep is refused rather than paid from Default.
 */

import { resolveActivePoolForContext } from "../agents/routing/active-pool.js";
import { UNREADABLE_ACCOUNT_POOL_ID } from "../agents/routing/pools-store.js";
import { payingPoolIdOf } from "../agents/routing/session-pool-rule.js";
import { memorySpaceProjectAssociations } from "../knowledge/memory-space-projects.js";
import {
  resolveMemorySpaceRoutingProject,
  type MemorySpaceProjectPool,
  type MemorySpaceRoutingInput,
  type MemorySpaceRoutingProject,
} from "../knowledge/memory-space-routing-project.js";
import { getMemorySystem, type MemorySystemRow } from "../knowledge/memory-systems.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { MemorySpacePermanentFaultError, MemorySpaceTransientFaultError } from "../memory-spaces/provider.js";
import { UNREADABLE_PROJECT_ID } from "../projects/pool-read.js";
import { ENGRAM_AGENT_ID } from "../projects/types.js";
import { engramSleepSlugFromSessionKey } from "./runtime-policy.js";

export { engramSleepSlugFromSessionKey };

const log = createSubsystemLogger("engram");

export type EngramSleepProjectPool = MemorySpaceProjectPool;

export type EngramSleepRoutingProject = MemorySpaceRoutingProject;

/** What decides a sleep's project: the space's kind, owner and projects. */
export type EngramSleepSpace = MemorySpaceRoutingInput;

export type EngramSleepRoutingDeps = {
  readSpace?: (slug: string) => Pick<MemorySystemRow, "memory_id" | "space_kind" | "owner_agent_id"> | null;
  spaceProjects?: (
    row: Pick<MemorySystemRow, "memory_id" | "space_kind" | "owner_agent_id">,
  ) => Array<{ id: string; name: string }>;
  isRuleMemberAgent?: (agentId: string) => boolean;
  projectPoolId?: (projectId: string) => string;
};

function defaultProjectPoolId(projectId: string): string {
  return payingPoolIdOf(resolveActivePoolForContext({ agentId: ENGRAM_AGENT_ID, projectId }));
}

/** The project a sleep of this space is routed as (the shared rule, `knowledge/memory-space-routing-project.ts`). */
export function resolveEngramSpaceRoutingProject(
  space: EngramSleepSpace,
  deps: Pick<EngramSleepRoutingDeps, "isRuleMemberAgent" | "projectPoolId"> = {},
): EngramSleepRoutingProject {
  return resolveMemorySpaceRoutingProject(space, {
    projectPoolId: deps.projectPoolId ?? defaultProjectPoolId,
    ...(deps.isRuleMemberAgent ? { isRuleMemberAgent: deps.isRuleMemberAgent } : {}),
    onOwnerInSeveralProjects: ({ slug, ownerAgentId, projectIds }) =>
      log.info(
        `evt=engram-sleep-route-shared-owner slug=${slug} owner=${ownerAgentId} projects=${projectIds.join(",")} route=default`,
      ),
  });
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

/** Why a sleep whose projects' account pools cannot be read did not run. It is tried again, and Sleep stays on. */
export function engramSleepPoolsUnreadableError(
  result: Extract<EngramSleepRoutingProject, { kind: "pools_unreadable" }>,
): MemorySpaceTransientFaultError {
  const unread = result.projects
    .filter((entry) => entry.poolId === UNREADABLE_ACCOUNT_POOL_ID)
    .map((entry) => entry.projectName)
    .join(", ");
  return new MemorySpaceTransientFaultError({
    category: "routing",
    code: "project_pools_unreadable",
    reason: `Memory Space ${JSON.stringify(result.slug)} is linked to projects whose account pools could not be read: ${unread}. Engram cannot tell whose accounts its sleep should use, so it did not run it.`,
    remediation:
      "Open each of those projects, choose its pools again under Account pools and save. Its inbox waits; nothing is lost.",
  });
}

/**
 * The project a turn on this session is routed as. A sleep session is routed
 * as its space's project (above); every other session, and a sleep whose
 * space has none, as the project it is filed in. A sleep whose space's pools
 * differ, or cannot be read, throws: it is never paid from Default instead. A
 * filing that cannot be read is `UNREADABLE_PROJECT_ID`, which no pool pays for.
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
    if (routing.kind === "pools_unreadable") {
      log.warn(`evt=engram-sleep-refused-pools-unreadable slug=${routing.slug}`);
      throw engramSleepPoolsUnreadableError(routing);
    }
  }
  try {
    return readSessionProjectId(sessionKey)?.trim() || undefined;
  } catch {
    return UNREADABLE_PROJECT_ID;
  }
}
