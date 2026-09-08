import {
  DEFAULT_PROJECT_ID,
  hasSessionProjectAssignment,
  listProjectsForEntity,
  setSessionProjectId,
} from "../../projects/store.js";

/**
 * The Project a scheduled task belongs to, from the project graph.
 *
 * A cron job is a `scheduled_task` entity, and it is filed when it is created:
 * the dashboard's cron page calls `project.entity.created` with the Project the
 * page is showing, and the cron tool calls it with the creating chat's Project
 * (`agents/tools/cron-tool.ts`). A scheduled task is a single-Project entity, so
 * there is one answer or none.
 *
 * Undefined means the job carries no membership -- created by a route that files
 * none, such as a direct `cron.add` over the RPC -- and its runs stay where an
 * unfiled session goes, the Default Project.
 */
export function resolveCronJobProjectId(jobId: string): string | undefined {
  const id = jobId.trim();
  if (!id) {
    return undefined;
  }
  try {
    return listProjectsForEntity("scheduled_task", id)[0]?.id;
  } catch {
    // The project graph is a catalogue, not a precondition for running a task.
    return undefined;
  }
}

/**
 * File this run's sessions in the Project the job belongs to.
 *
 * A cron run session was catalogued in the Default Project whatever the job
 * said, because nothing ever wrote a `session_projects` row for it and an
 * unfiled session reads as Default. The 0.3.206 integration-5 probe read
 * `projectId: "00000000-0000-0000-0000-000000000000"` on both of its run
 * sessions while their owner agent's work sat in another Project
 * (abnormality 3, unchanged from integration-4). A scheduled task that belongs
 * to a Project should do its work there.
 *
 * The base key (`agent:<id>:cron:<jobId>`) is stamped only when nobody has filed
 * it, so moving a cron chat by hand is not undone on the next run;
 * the per-run key is fresh every run and is always stamped. A job in no Project,
 * or one whose Project is the Default, is left alone -- writing the Default
 * explicitly would turn "never filed" into "deliberately filed there" and
 * silence the stamp for ever.
 *
 * Never throws: a catalogue write must not fail a scheduled run.
 */
export function fileCronRunSessionsInJobProject(params: {
  jobId: string;
  sessionKeys: readonly string[];
  onError?: (error: unknown) => void;
}): string | undefined {
  const projectId = resolveCronJobProjectId(params.jobId);
  if (!projectId || projectId === DEFAULT_PROJECT_ID) {
    return undefined;
  }
  const keys = [...new Set(params.sessionKeys.map((key) => key.trim()).filter(Boolean))];
  for (const sessionKey of keys) {
    try {
      if (hasSessionProjectAssignment(sessionKey)) {
        continue;
      }
      setSessionProjectId(sessionKey, projectId);
    } catch (error) {
      params.onError?.(error);
    }
  }
  return projectId;
}
