// What importing chosen items leaves alone on a project that is already here.
//
// A project's allowed pools and default pool decide which accounts its chats
// run on, so who pays, and its default Workspace decides where its files go. A
// full restore brings them with the rest of the instance, and a project the
// import creates takes the backup's. A project that is already here keeps its
// own, whatever kind of backup the items come from and whatever the collision
// rule says: "overwrite" is about items, never about the project they go into.
// The one exception is a project without a default Workspace it can use: it
// gets the one the backup names for it, brought along or already here. The
// result screen names every such project.
//
// The same goes for how a kept item is linked: one that already belongs to the
// project keeps its access there.

import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { getGlobalLink, getProject, getProjectLink } from "../projects/store.js";
import type { ResourceAccessPolicy } from "../projects/types.js";
import type { ImportExistingProject } from "./full-contracts.js";
import { hasValidLocalProjectDefault } from "./import-legacy-shapes.js";
import {
  membershipEntityKey,
  type ImportPlan,
  type PlannedGlobalLink,
  type PlannedMembership,
  type PlannedProjectDefaultWorkspace,
} from "./planner.js";

/** The projects already here that an import of chosen items reaches, by id, each as it was before anything was written. */
export type ExistingProjects = ReadonlyMap<string, { hadDefaultWorkspace: boolean }>;

/**
 * Read before the appliers run. Empty for a full restore, which brings every
 * project's settings. A default Workspace that is gone from here, or that the
 * project no longer manages, counts as none, as it does to the import's checks.
 */
export function readExistingProjects(
  projects: ReadonlyArray<{ targetId: string; create: boolean }>,
  fullRestore: boolean,
): ExistingProjects {
  const existing = new Map<string, { hadDefaultWorkspace: boolean }>();
  for (const project of fullRestore ? [] : projects) {
    if (!project.create) {
      existing.set(project.targetId, { hadDefaultWorkspace: hasValidLocalProjectDefault(project.targetId) });
    }
  }
  return existing;
}

/** The items a plan keeps as they are here, by source key. */
export function keptItemKeys(plan: Pick<ImportPlan, "entities">): ReadonlySet<string> {
  return new Set(plan.entities.filter((entity) => entity.operation === "keep").map((entity) => entity.sourceKey));
}

/**
 * The access a planned membership asks for; undefined leaves the link as it
 * is (`applyProjectGraph`): a kept item that already belongs to the project.
 */
export function importedMembershipAccess(
  membership: PlannedMembership,
  kept: ReadonlySet<string>,
): ResourceAccessPolicy | undefined {
  const linkedHere =
    kept.has(membershipEntityKey(membership)) &&
    getProjectLink(membership.targetProjectId, membership.entityType, membership.targetEntityId) !== null;
  return linkedHere ? undefined : membership.access;
}

/** The access a planned every-project link asks for: its own here, for a kept item that has one. */
export function importedGlobalLinkAccess(link: PlannedGlobalLink, kept: ReadonlySet<string>): ResourceAccessPolicy {
  const here = kept.has(membershipEntityKey(link)) ? getGlobalLink(link.entityType, link.targetEntityId) : null;
  return here?.access ?? link.access;
}

/**
 * The planned default Workspaces the import writes, read after its links are
 * in place: every one for a project it creates, and for a project already here
 * only the first, when it had none. A kept Workspace the project may only use
 * stays that way, so it cannot become its default.
 */
export function defaultWorkspacesToWrite(
  planned: readonly PlannedProjectDefaultWorkspace[],
  existing: ExistingProjects,
  kept: ReadonlySet<string>,
): PlannedProjectDefaultWorkspace[] {
  const taken = new Set<string>();
  return planned.filter((projectDefault) => {
    const { targetProjectId, sourceWorkspaceId, targetWorkspaceId } = projectDefault;
    const project = existing.get(targetProjectId);
    if (!project) {
      return true;
    }
    if (project.hadDefaultWorkspace || taken.has(targetProjectId)) {
      return false;
    }
    const mayOnlyUse =
      kept.has(`workspace:${sourceWorkspaceId}`) &&
      getProjectLink(targetProjectId, "workspace", targetWorkspaceId)?.access !== "manage";
    if (mayOnlyUse) {
      return false;
    }
    taken.add(targetProjectId);
    return true;
  });
}

/** What the result screen says of each project that was already here, by its name here. */
export function describeExistingProjects(
  existing: ExistingProjects,
  written: readonly PlannedProjectDefaultWorkspace[],
): ImportExistingProject[] {
  const writtenByProject = new Map(written.map((item) => [item.targetProjectId, item.targetWorkspaceId]));
  return [...existing].map(([projectId, { hadDefaultWorkspace }]): ImportExistingProject => {
    const project = { projectId, name: getProject(projectId)?.name ?? projectId };
    const workspaceId = writtenByProject.get(projectId);
    if (workspaceId !== undefined) {
      return { ...project, defaultWorkspace: "set", defaultWorkspaceName: workspaceName(workspaceId) };
    }
    return { ...project, defaultWorkspace: hadDefaultWorkspace ? "kept" : "none" };
  });
}

function workspaceName(workspaceId: string): string {
  const row = getOrchestrationDb().prepare("SELECT name FROM workspaces WHERE id = ?").get(workspaceId) as
    | { name: string | null }
    | undefined;
  return row?.name?.trim() || workspaceId;
}
