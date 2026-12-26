import { listLinkedProjectEntityIds, projectMembershipSet } from "./store.js";
import { DEFAULT_PROJECT_ID } from "./types.js";

/**
 * The scheduled tasks a project shows, of those that exist now: the ones filed in it, and in the Default Project also
 * every task nothing has filed, which is where such a task runs (`cron/isolated-agent/run-project.ts`).
 *
 * It only reads. The lists used to file each unfiled task under Default first, so opening a page wrote memberships.
 */
export function scheduledTaskIdsShownInProject(projectId: string, taskIds: readonly string[]): Set<string> {
  const shown = projectMembershipSet(projectId, "scheduled_task");
  if (projectId.trim() !== DEFAULT_PROJECT_ID) {
    return shown;
  }
  const filed = new Set(listLinkedProjectEntityIds("scheduled_task"));
  for (const id of taskIds) {
    if (!filed.has(id)) {
      shown.add(id);
    }
  }
  return shown;
}
