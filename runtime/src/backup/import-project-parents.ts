import { getTaggedLogger } from "../logging/tagged-log.js";
import type { ProjectGraphDroppedParent } from "../projects/types.js";

/**
 * Project parents on a portable import (private-repo/1p/plans/projects/sections/07-project-parents.md
 * R1). A project the import creates takes its parent through the archive's
 * own project map, so it can only land under a project that came in the same
 * archive (or that archive project's mapped target). A project that already
 * exists here keeps its own parent. A parent the archive does not carry is
 * dropped and reported, leaving the created project top level; whatever the
 * tree then refuses (a cycle, Default Project, too deep) is dropped the same
 * way by `applyProjectGraph`.
 */

/** Why a parent was dropped before the tree saw it. */
export const PARENT_NOT_IN_ARCHIVE = "project_parent_not_in_archive";

export function mapImportedProjectParents(
  sources: ReadonlyArray<{ sourceId: string; parentSourceId?: string | null }>,
  inputs: ReadonlyArray<{ sourceId: string; targetId: string; create: boolean }>,
  projectIdMap: Readonly<Record<string, string>>,
): { parentTargets: Map<string, string>; dropped: ProjectGraphDroppedParent[] } {
  const parentSourceById = new Map(sources.map((source) => [source.sourceId, source.parentSourceId ?? null]));
  const parentTargets = new Map<string, string>();
  const dropped: ProjectGraphDroppedParent[] = [];
  for (const input of inputs) {
    const parentSourceId = parentSourceById.get(input.sourceId) ?? null;
    if (!input.create || parentSourceId === null) {
      continue;
    }
    const parentTargetId = Object.hasOwn(projectIdMap, parentSourceId) ? projectIdMap[parentSourceId] : undefined;
    if (!parentSourceById.has(parentSourceId) || !parentTargetId) {
      dropped.push({ projectId: input.targetId, parentId: parentSourceId, reason: PARENT_NOT_IN_ARCHIVE });
      continue;
    }
    parentTargets.set(input.targetId, parentTargetId);
  }
  return { parentTargets, dropped };
}

/** A dropped parent is worth a line, never worth failing the import. Ids only. */
export function reportDroppedParents(dropped: ReadonlyArray<ProjectGraphDroppedParent>): void {
  if (dropped.length === 0) {
    return;
  }
  getTaggedLogger("backup-import").warn(
    {
      evt: "project-parent-dropped",
      count: dropped.length,
      parents: dropped
        .slice(0, 10)
        .map((parent) => `${parent.projectId}<${parent.parentId}:${parent.reason}`)
        .join(","),
    },
    "left imported projects top level whose parent did not arrive or that the project tree refused",
  );
}
