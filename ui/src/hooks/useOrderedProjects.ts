import { useMemo } from "react";
import { useProjectOptional } from "@/contexts/ProjectContext";
import { useRecentProjects } from "@/hooks/useRecentProjects";
import { orderProjectsByPinned } from "@/lib/project-ordering";

/**
 * Projects in the order the project selector lists them: pinned first, then by
 * most recent use, each group newest first (`orderProjectsByPinned`). Every
 * list of projects a person picks from uses it, so a project sits in the same
 * place wherever it is offered (operator, 2026-10-13: "the projects list in
 * the flows page, and any others, should use the pinned and recent projects
 * algorithm the main projects selector uses").
 */
export function useOrderedProjects<T extends { id: string }>(projects: T[]): T[] {
  const pinnedProjectIds = useProjectOptional()?.pinnedProjectIds;
  const recentProjectUsage = useRecentProjects();
  return useMemo(
    () => orderProjectsByPinned(projects, pinnedProjectIds ?? new Set<string>(), recentProjectUsage),
    [projects, pinnedProjectIds, recentProjectUsage],
  );
}
