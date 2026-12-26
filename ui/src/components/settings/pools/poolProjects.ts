import { projectEffectivePoolId, projectHasPoolSettings } from "@/components/pools/pool-chooser-model";
import type { AccountPool } from "@/gateway/accountPools";

export type PoolUsedByProjectRef = {
  id: string;
  name: string;
  defaultPoolId?: string;
  allowedPools?: string[];
};

/**
 * The projects that use a pool, in the order the project list gives them.
 * The one owner of that rule: "Used by" and the line that names a shared pool's
 * projects both read it, so their names and counts cannot disagree.
 */
export function projectsUsingPool(
  pool: Pick<AccountPool, "id" | "isDefault">,
  projects: readonly PoolUsedByProjectRef[],
): PoolUsedByProjectRef[] {
  return projects.filter((project) => {
    if (projectEffectivePoolId(project) === pool.id) return true;
    if (!projectHasPoolSettings(project) && pool.isDefault) return true;
    return (
      Array.isArray(project.allowedPools) &&
      project.allowedPools.some((id) => id.trim() === pool.id)
    );
  });
}

/** Whether the pool's tab says who shares it: two or more projects, or a list that could not be read. */
export function poolSharingLineShows(projectCount: number, projectsReadFailed: boolean): boolean {
  return projectsReadFailed || projectCount > 1;
}
