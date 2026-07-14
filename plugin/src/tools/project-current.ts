import {
  getProject,
  getSessionProjectId,
  resolveProjectIdByIdOrName,
} from "../projects.js";
import { changeSessionProject } from "../session-project-change.js";

export function createProjectCurrentTool(sessionKey?: string) {
  return {
    name: "project_current",
    label: "Current Project",
    description:
      "Read or switch the current chat's project. Switching changes the project inherited by new entities and the scope used by project-aware search and skills. A switch clears session-loaded skills and the cached skill snapshot, then appends a model-visible system notice so the agent can reload task-specific skills. It does not change another chat or the operator's sidebar selection.",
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
        if (!sessionKey) throw new Error("session_key_required");
        if (typeof raw.project === "string" && raw.project.trim()) {
          await changeSessionProject(sessionKey, resolveProjectIdByIdOrName(raw.project.trim()));
        }
        const projectId = getSessionProjectId(sessionKey);
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({ sessionKey, project: getProject(projectId) }, null, 2),
          }],
        };
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }) }],
          isError: true,
        };
      }
    },
  };
}
