/**
 * A job's coordinator chat is filed under the job's project before its first turn.
 *
 * The dashboard starts a coordinator by asking the gateway for its session key (`job.run`, `job.runStart`) and then
 * sending the first turn to that key; the orchestrator starts one itself when it resumes a job that has none
 * (`orchestrator/resume.ts`). In neither case was a chat there to take a project from, so the coordinator and every
 * worker it spawned read as the Default Project and paid from its pool, whatever project the job belonged to.
 *
 * The job's project is the project graph's answer (a job is a single-project entity), read here once, so the
 * dashboard does not have to send it and cannot send a different one. A job in no project, or in the Default Project,
 * stays unfiled: Default, as today. The agent's own pool still wins over the project's (`active-pool.ts`).
 *
 * Throws when the project cannot be read: a coordinator that cannot be filed must not start on another pool's
 * accounts.
 */
import { listProjectsForEntity } from "../../projects/store.js";
import { fileStarterSession } from "../../projects/starter-session-project.js";

export function jobProjectId(jobId: string): string | undefined {
  const id = jobId.trim();
  return id ? listProjectsForEntity("job", id)[0]?.id : undefined;
}

/** File the coordinator's chat under its job's project. Returns the project it is filed in, if any. */
export function fileCoordinatorSessionInJobProject(jobId: string, sessionKey: string): string | undefined {
  return fileStarterSession({ sessionKey, projectId: jobProjectId(jobId) }).projectId;
}
