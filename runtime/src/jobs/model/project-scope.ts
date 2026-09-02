/**
 * The Project a job belongs to, and the agents that Project makes available.
 *
 * A security boundary: it is what stands between "the coordinator picked an
 * agent" and "the coordinator picked an agent from another customer's
 * Project". Jobs are single-Project entities, and a missing or ambiguous
 * binding is treated as an invalid boundary rather than as licence to fall
 * back to the global agent registry.
 */

import { listProjectsForEntity, projectMembershipSet, type Project } from "../../projects/store.js";

export type JobProjectScope =
  | {
      ok: true;
      project: Project;
      agentIds: Set<string>;
    }
  | {
      ok: false;
      error: "job_project_binding_invalid";
      message: string;
    };

/**
 * Resolve the single Project that owns a job and its effective agent roster.
 *
 * Jobs are single-Project entities. Treat a missing or ambiguous binding as an
 * invalid security boundary rather than falling back to the global registry.
 */
export function resolveJobProjectScope(jobId: string): JobProjectScope {
  const projects = listProjectsForEntity("job", jobId);
  if (projects.length !== 1) {
    return {
      ok: false,
      error: "job_project_binding_invalid",
      message:
        `Job ${jobId} must belong to exactly one Project before agents can be selected or assigned. ` +
        `Found ${projects.length}.`,
    };
  }

  const project = projects[0];
  return {
    ok: true,
    project,
    agentIds: projectMembershipSet(project.id, "agent"),
  };
}

export function validateJobAgentMembership(
  jobId: string,
  agentId: string,
):
  | JobProjectScope
  | {
      ok: false;
      error: "agent_not_in_job_project";
      message: string;
    } {
  const scope = resolveJobProjectScope(jobId);
  if (!scope.ok) {
    return scope;
  }
  if (scope.agentIds.has(agentId)) {
    return scope;
  }

  return {
    ok: false,
    error: "agent_not_in_job_project",
    message:
      `Agent "${agentId}" is not available in this job's Project. ` +
      "Select a worker from the coordinator's Available Agents list. No task was claimed and no worker was started.",
  };
}
