import { scheduledTaskIdsShownInProject } from "../projects/scheduled-task-members.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import type { ExportScope, Selection } from "./manifest.js";
import { getScheduledTaskAdapter, type PortableScheduledTask } from "./scheduled-task-adapter.js";
import { captureExportProjectGraph, type ExportProjectGraph } from "./scope.js";

/** Every scheduled task there is; a failure names the type, as the counts' own do. */
async function scheduledTasks(): Promise<PortableScheduledTask[]> {
  try {
    return await getScheduledTaskAdapter().list({ includeDisabled: true });
  } catch (err) {
    throw new Error(`scheduledTask: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/**
 * The project graph a selection is exported with: the stored one, plus the scheduled tasks nobody has filed, as the
 * Default Project's.
 *
 * Such a task has no stored membership but is shown in the Default Project and runs there, so a backup of that
 * project holds it, and a restore files it there. A full backup takes every task, filed or not, and needs no help.
 * The tasks are read only when the selection names them and the Default Project is in scope.
 */
export async function exportProjectGraphFor(scope: ExportScope, selection: Selection): Promise<ExportProjectGraph> {
  const graph = captureExportProjectGraph(scope);
  const wanted = selection.scheduledTasks;
  if (
    scope.kind === "instance" ||
    !wanted ||
    wanted.length === 0 ||
    !graph.projects.some((project) => project.sourceId === DEFAULT_PROJECT_ID)
  ) {
    return graph;
  }
  const tasks = await scheduledTasks();
  const stored = new Set(
    graph.memberships
      .filter(
        (membership) => membership.sourceProjectId === DEFAULT_PROJECT_ID && membership.entityType === "scheduled_task",
      )
      .map((membership) => membership.sourceEntityId),
  );
  const unfiled = [
    ...scheduledTaskIdsShownInProject(
      DEFAULT_PROJECT_ID,
      tasks.map((task) => task.id),
    ),
  ].filter((id) => !stored.has(id));
  return {
    ...graph,
    memberships: [
      ...graph.memberships,
      ...unfiled.toSorted().map((id) => ({
        sourceProjectId: DEFAULT_PROJECT_ID,
        entityType: "scheduled_task" as const,
        sourceEntityId: id,
        // What filing a task gives it (`insertLinks`).
        access: "use" as const,
      })),
    ],
  };
}
