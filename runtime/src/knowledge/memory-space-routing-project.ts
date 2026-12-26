/**
 * The project a Memory Space's background model calls are routed as, so they
 * are paid from that project's account pool. One set of rules for every caller
 * that works for a space with no chat behind it: Engram's sleep
 * (`engram/sleep-routing-project.ts`) and Fold's calls through the passthrough
 * agent (`gateway/fold-project-routing.ts`). Each caller decides what to do
 * with the answer; this module only reads.
 *
 * Which project, by the kind of space:
 * - An agent's own space follows its owner's projects. An owner that is in
 *   projects by rule (primary, System or seeded agents) has no project of its
 *   own. An owner in exactly one non-Default project takes it. An owner in
 *   several works for all of them, so its space keeps the Default route.
 * - A shared space follows its project links. One non-Default link takes that
 *   project. Several whose pools agree take the first by id. Several whose
 *   pools differ are a misconfiguration, answered as `pools_differ` with each
 *   project and its pool. Several with a pool that cannot be read are answered
 *   as `pools_unreadable`: nothing says yet whether they agree.
 * - Anything else (no space, no project) keeps the Default route.
 */

import { UNREADABLE_ACCOUNT_POOL_ID } from "../agents/routing/pools-store.js";
import { isRuleMemberAgent } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";

export type MemorySpaceProjectPool = { projectId: string; projectName: string; poolId: string };

export type MemorySpaceRoutingProject =
  | { kind: "none"; slug?: string; reason: string }
  | { kind: "project"; slug: string; projectId: string }
  | { kind: "pools_differ"; slug: string; projects: MemorySpaceProjectPool[] }
  | { kind: "pools_unreadable"; slug: string; projects: MemorySpaceProjectPool[] };

/** What decides a space's routing project: its kind, owner and projects. */
export type MemorySpaceRoutingInput = {
  slug: string;
  kind: "agent" | "shared";
  ownerAgentId: string | null;
  projects: ReadonlyArray<{ id: string; name: string }>;
};

export type MemorySpaceRoutingDeps = {
  /** The pool a project's calls take, as the calling agent resolves it (`payingPoolIdOf` when it cannot be read). */
  projectPoolId: (projectId: string) => string;
  isRuleMemberAgent?: (agentId: string) => boolean;
  /** Told when an agent's own space keeps Default because its owner is in several projects. */
  onOwnerInSeveralProjects?: (input: { slug: string; ownerAgentId: string; projectIds: string[] }) => void;
};

/** The project this space's background calls are routed as (rules at the top of this file). */
export function resolveMemorySpaceRoutingProject(
  space: MemorySpaceRoutingInput,
  deps: MemorySpaceRoutingDeps,
): MemorySpaceRoutingProject {
  const { slug } = space;
  const projects = [...new Map(space.projects.map((project) => [project.id, project])).values()]
    .filter((project) => project.id !== DEFAULT_PROJECT_ID)
    .toSorted((left, right) => left.id.localeCompare(right.id));
  if (projects.length === 0) {
    return { kind: "none", slug, reason: "no_project" };
  }
  if (space.kind === "agent") {
    const ownerAgentId = space.ownerAgentId?.trim() || null;
    if (!ownerAgentId) {
      return { kind: "none", slug, reason: "no_owner" };
    }
    if ((deps.isRuleMemberAgent ?? isRuleMemberAgent)(ownerAgentId)) {
      return { kind: "none", slug, reason: "owner_in_projects_by_rule" };
    }
    if (projects.length === 1) {
      return { kind: "project", slug, projectId: projects[0].id };
    }
    deps.onOwnerInSeveralProjects?.({ slug, ownerAgentId, projectIds: projects.map((project) => project.id) });
    return { kind: "none", slug, reason: "owner_in_several_projects" };
  }
  if (projects.length === 1) {
    return { kind: "project", slug, projectId: projects[0].id };
  }
  const pools = projects.map((project) => ({
    projectId: project.id,
    projectName: project.name,
    poolId: deps.projectPoolId(project.id),
  }));
  if (pools.some((entry) => entry.poolId === UNREADABLE_ACCOUNT_POOL_ID)) {
    return { kind: "pools_unreadable", slug, projects: pools };
  }
  if (new Set(pools.map((entry) => entry.poolId)).size === 1) {
    return { kind: "project", slug, projectId: pools[0].projectId };
  }
  return { kind: "pools_differ", slug, projects: pools };
}
