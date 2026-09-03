import {
  assertProjectEntityType,
  getProject,
  getSessionProjectId,
  listLinksForProject,
  resolveProjectIdByIdOrName,
} from "../../projects/store.js";
import { workspaceGet } from "../../workspaces/manager.js";

export function createProjectGetTool(sessionKey?: string) {
  return {
    name: "project_get",
    label: "Inspect Project",
    description:
      "Inspect one project and its members. Pass a project id or exact name; omit it to inspect the current chat's project.",
    parameters: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project id or exact name. Defaults to the current chat's project." },
        entity_type: {
          type: "string",
          enum: ["agent", "workspace", "memory", "job", "flow", "scheduled_task", "contact_list"],
          description: "Optional member-type filter.",
        },
      },
    },
    async execute(_id: string, raw: Record<string, unknown>) {
      try {
        const value =
          typeof raw.project === "string" && raw.project.trim()
            ? raw.project.trim()
            : sessionKey
              ? getSessionProjectId(sessionKey)
              : "";
        const projectId = resolveProjectIdByIdOrName(value);
        const project = getProject(projectId);
        const defaultWorkspace = project?.defaultWorkspaceId ? await workspaceGet(project.defaultWorkspaceId) : null;
        const entityType = raw.entity_type === undefined ? undefined : assertProjectEntityType(raw.entity_type);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  project,
                  defaultWorkspace,
                  members: listLinksForProject(projectId, entityType),
                },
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
