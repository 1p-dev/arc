import { workspaceCreate } from "./workspace-manager.js";
import { resolveCreationProjectIds } from "./project-context.js";
import { setProjectLink } from "../projects.js";
import {
  resolveWorkspaceCallerProjectId,
  type WorkspaceCallerContext,
} from "../workspace-access.js";

export function createWorkspaceCreateTool(context: WorkspaceCallerContext = {}) {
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
        const requestedProjectId = project_id?.trim() || undefined;
        // Resolve the creation target with the same resolver the access layer
        // uses. Creation used to fall back to the Default Project whenever the
        // caller had no session, while access fails closed to global links for
        // exactly that caller, so the new Workspace was registered into a
        // Project the creator was not in: invisible to workspace_list and
        // undeletable by the id workspace_create had just handed back. Bind
        // only to a Project the caller named or already sits in.
        const callerProjectId = resolveWorkspaceCallerProjectId(context);
        if (!requestedProjectId && !callerProjectId) {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: "project_id_required",
                message:
                  "This caller has no Project context, so a new workspace would be unreachable to it. Pass project_id -- use project_list to choose one.",
              }),
            }],
          };
        }
        const projectIds = resolveCreationProjectIds({
          projectId: requestedProjectId ?? callerProjectId,
        });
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
