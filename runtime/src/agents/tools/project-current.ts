import { getJobIdForSession } from "../../jobs/store/jobs.js";
import { listProjectAncestors } from "../../projects/ancestry.js";
import {
  getProject,
  getSessionProjectId,
  listProjectsForEntity,
  resolveProjectIdByIdOrName,
} from "../../projects/store.js";
import { changeSessionProject } from "../../sessions/session-project-change.js";

function assertJobProjectSwitchAllowed(sessionKey: string, targetProjectId: string): void {
  const jobId = getJobIdForSession(sessionKey);
  if (!jobId) {
    return;
  }
  const projects = listProjectsForEntity("job", jobId);
  if (projects.length !== 1) {
    throw new Error(
      `job_session_project_binding_invalid: job ${jobId} must belong to exactly one Project before its sessions can change Project`,
    );
  }
  const jobProject = projects[0];
  if (jobProject.id === targetProjectId) {
    return;
  }
  const targetProject = getProject(targetProjectId);
  throw new Error(
    `job_session_project_immutable: this session belongs to job ${jobId} in Project "${jobProject.name}" and cannot move to Project "${targetProject?.name ?? targetProjectId}". Repair or report Workspace access without changing the job session's Project.`,
  );
}

export function createProjectCurrentTool(sessionKey?: string) {
  return {
    name: "project_current",
    label: "Current Project",
    description:
      "Read or switch the current chat's project. Job coordinator and worker sessions are pinned to their job's Project and cannot switch away from it. Switching an ordinary chat changes the project inherited by new entities and the scope used by project-aware search and skills. A switch clears session-loaded skills and the cached skill snapshot, then appends a model-visible system notice so the agent can reload task-specific skills. The chat's team (its lead and helper chats) moves with it; no other chat changes, nor the operator's sidebar selection.",
    parameters: {
      type: "object",
      properties: {
        project: {
          type: "string",
          description: "Project id or exact name to switch to. Omit to inspect the current project.",
        },
      },
    },
    async execute(_id: string, raw: Record<string, unknown>) {
      try {
        if (!sessionKey) {
          throw new Error("session_key_required");
        }
        if (typeof raw.project === "string" && raw.project.trim()) {
          const targetProjectId = resolveProjectIdByIdOrName(raw.project.trim());
          assertJobProjectSwitchAllowed(sessionKey, targetProjectId);
          await changeSessionProject(sessionKey, targetProjectId);
        }
        const projectId = getSessionProjectId(sessionKey);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                { sessionKey, project: getProject(projectId), ancestors: listProjectAncestors(projectId) },
                null,
                2,
              ),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }),
            },
          ],
          isError: true,
        };
      }
    },
  };
}
