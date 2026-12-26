/**
 * The project a Fold call through the passthrough agent is routed as, so it is
 * paid from the pool of the Memory Space it works for.
 *
 * Fold names the project it is working for in one header on every model call
 * made for a project. A Fold project here is the index the instance made for
 * one of its own Memory Spaces (`memory_spaces.index_made`). A connected
 * space's `index_made` is a source on another Fold, never a project of this
 * one, so only the instance's own spaces are matched. The space's routing
 * project comes from the shared rule (`knowledge/memory-space-routing-project.ts`,
 * the one Engram's sleep uses), and the turn is routed as that project. The
 * passthrough session itself is never filed under it: the passthrough reaper
 * keeps a session filed in a non-Default project for ever, and Fold makes
 * thousands of calls a day.
 *
 * No header, a Fold project no space made, a space with no project, or a shared
 * space whose projects pay from different pools: the call keeps the Default
 * route, with a log line where something is wrong. A store or a project's
 * account pools that can't be read: the call is routed as
 * `UNREADABLE_PROJECT_ID`, whose pools never read, so it is refused rather than
 * paid from the Default Pool.
 */

import { resolveActivePoolForContext } from "../agents/routing/active-pool.js";
import { payingPoolIdOf } from "../agents/routing/session-pool-rule.js";
import { memorySpaceProjectAssociations } from "../knowledge/memory-space-projects.js";
import {
  resolveMemorySpaceRoutingProject,
  type MemorySpaceRoutingInput,
  type MemorySpaceRoutingProject,
} from "../knowledge/memory-space-routing-project.js";
import { getMemorySystemByMemoryId, type MemorySystemRow } from "../knowledge/memory-systems.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { findStoredMemorySpacesByIndexMade, type StoredMemorySpace } from "../memory-space-registry/store.js";
import { UNREADABLE_PROJECT_ID } from "../projects/pool-read.js";
import { PASSTHROUGH_AGENT_ID } from "../projects/types.js";

const log = createSubsystemLogger("gateway/fold-project");

/** The header Fold sends with the id of the Fold project a call is made for. */
export const FOLD_PROJECT_HEADER = "x-fold-project";

/** Longer than any id Fold makes; anything longer is not one, and is not looked up. */
const MAX_FOLD_PROJECT_ID_LENGTH = 128;

export type FoldProjectRoutingDeps = {
  spacesMadeAs?: (foldProjectId: string) => StoredMemorySpace[];
  instanceSystem?: (memoryId: string) => MemorySystemRow | null;
  spaceProjects?: (
    row: Pick<MemorySystemRow, "memory_id" | "space_kind" | "owner_agent_id">,
  ) => Array<{ id: string; name: string }>;
  projectPoolId?: (projectId: string) => string;
  isRuleMemberAgent?: (agentId: string) => boolean;
};

function passthroughProjectPoolId(projectId: string): string {
  return payingPoolIdOf(resolveActivePoolForContext({ agentId: PASSTHROUGH_AGENT_ID, projectId }));
}

/** The space's kind, owner and projects, as the shared rule reads them. */
function routingInputOf(memoryId: string, deps: FoldProjectRoutingDeps): MemorySpaceRoutingInput | null {
  const system = (deps.instanceSystem ?? getMemorySystemByMemoryId)(memoryId);
  if (!system) {
    return null;
  }
  return {
    slug: system.slug,
    kind: system.space_kind === "agent" ? "agent" : "shared",
    ownerAgentId: system.owner_agent_id,
    projects: (deps.spaceProjects ?? memorySpaceProjectAssociations)(system),
  };
}

/** The routing answer for a Fold project id (rules at the top of this file). */
export function resolveFoldProjectRouting(
  foldProjectId: string,
  deps: FoldProjectRoutingDeps = {},
): MemorySpaceRoutingProject {
  const spaces = (deps.spacesMadeAs ?? findStoredMemorySpacesByIndexMade)(foldProjectId).filter(
    (space) => space.kind === "instance",
  );
  if (spaces.length === 0) {
    return { kind: "none", reason: "no_space" };
  }
  if (spaces.length > 1) {
    log.warn(`evt=fold-project-route-ambiguous spaces=${spaces.length} route=default`);
    return { kind: "none", reason: "several_spaces" };
  }
  const input = routingInputOf(spaces[0].id, deps);
  if (!input) {
    return { kind: "none", reason: "space_not_found" };
  }
  return resolveMemorySpaceRoutingProject(input, {
    projectPoolId: deps.projectPoolId ?? passthroughProjectPoolId,
    ...(deps.isRuleMemberAgent ? { isRuleMemberAgent: deps.isRuleMemberAgent } : {}),
  });
}

/** The log line for a shared space whose projects pay from different pools: the space and each project with its pool, so its links can be put right. */
export function describeFoldProjectPoolsDiffer(
  result: Extract<MemorySpaceRoutingProject, { kind: "pools_differ" }>,
): string {
  const projects = result.projects
    .map((entry) => `project=${JSON.stringify(entry.projectName)} pool=${entry.poolId}`)
    .join(" ");
  return `evt=fold-project-route-pools-differ space=${JSON.stringify(result.slug)} ${projects} route=default`;
}

/**
 * The project a Fold call is routed as, or undefined for the Default route.
 * Never throws: a read that fails gives `UNREADABLE_PROJECT_ID` and logs.
 */
export function foldProjectRoutingProjectId(
  headerValue: string | undefined,
  deps: FoldProjectRoutingDeps = {},
): string | undefined {
  const foldProjectId = headerValue?.trim();
  if (!foldProjectId || foldProjectId.length > MAX_FOLD_PROJECT_ID_LENGTH) {
    return undefined;
  }
  let routing: MemorySpaceRoutingProject;
  try {
    routing = resolveFoldProjectRouting(foldProjectId, deps);
  } catch (error) {
    log.warn(
      `evt=fold-project-route-unreadable error=${error instanceof Error ? error.name : "unknown"} route=refused`,
    );
    return UNREADABLE_PROJECT_ID;
  }
  if (routing.kind === "project") {
    return routing.projectId;
  }
  if (routing.kind === "pools_unreadable") {
    log.warn(`evt=fold-project-route-pools-unreadable space=${JSON.stringify(routing.slug)} route=refused`);
    return UNREADABLE_PROJECT_ID;
  }
  if (routing.kind === "pools_differ") {
    log.warn(describeFoldProjectPoolsDiffer(routing));
  }
  return undefined;
}
