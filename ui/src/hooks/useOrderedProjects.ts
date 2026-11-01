import { useMemo } from "react";
import { useProjectOptional } from "@/contexts/ProjectContext";
import { useRecentProjects } from "@/hooks/useRecentProjects";
import { projectTreeRows, type ProjectTreeInput, type ProjectTreeRow } from "@/lib/project-tree";

/**
 * Projects as rows of the project tree, in the order the project selector
 * lists them: children under their parent, and each level pinned first, then
 * by most recent use (`projectTreeRows`). Every list of projects a person picks
 * from uses it, so a project sits in the same place wherever it is offered
 * (operator, 2026-10-13: "the projects list in the flows page, and any others,
 * should use the pinned and recent projects algorithm the main projects
 * selector uses").
 */
export function useOrderedProjects<T extends ProjectTreeInput>(projects: T[]): Array<ProjectTreeRow<T>> {
  const pinnedProjectIds = useProjectOptional()?.pinnedProjectIds;
  const recentProjectUsage = useRecentProjects();
  return useMemo(
    () => projectTreeRows(projects, pinnedProjectIds ?? new Set<string>(), recentProjectUsage),
    [projects, pinnedProjectIds, recentProjectUsage],
  );
}
