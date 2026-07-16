import { workspaceCreate } from "./workspace-manager.js";
import { resolveCreationProjectIds } from "./project-context.js";
import { setProjectLink } from "../projects.js";

export function createWorkspaceCreateTool(sessionKey?: string) {
  return {
    name: "workspace_create",
    label: "Create Workspace",
    description: "Create a named workspace directory. Returns ID and path.",
    parameters: {
      type: "object",
      required: ["name"],
      properties: {
        name: {
          type: "string",
          description: "Human-readable workspace name, e.g. 'agency-agent' or 'my-project'.",
        },
        description: {
          type: "string",
          description: "Optional short description of the workspace.",
        },
        project_id: {
          type: "string",
          description:
            "Project id or exact name. Defaults to the current chat's project. Use project_list to choose another.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const { name, description, project_id } = params as { name: string; description?: string; project_id?: string };
      try {
        const projectIds = resolveCreationProjectIds({ projectId: project_id, sessionKey });
        const ws = await workspaceCreate({ name, description, isManual: false, projectIds });
        for (const projectId of projectIds) {
          setProjectLink({
            projectId,
            entityType: "workspace",
            entityId: ws.id,
            access: "manage",
          });
        }
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              workspaceId: ws.id,
              localPath: ws.localPath,
              name: ws.name,
              slug: ws.slug,
              message: `Workspace '${ws.name}' created at ${ws.localPath}`,
            }, null, 2),
          }],
        };
      } catch (error) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "workspace_create_failed",
              message: (error as Error).message,
            }),
          }],
        };
      }
    },
  };
}
