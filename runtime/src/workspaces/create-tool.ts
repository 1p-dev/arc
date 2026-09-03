import { resolveCreationProjectIds } from "../projects/store.js";
import { setProjectLink } from "../projects/store.js";
import { resolveWorkspaceCallerProjectId, type WorkspaceCallerContext } from "./access.js";
import { workspaceCreate } from "./manager.js";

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
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const { name, description } = params as { name: string; description?: string };
      try {
        // The Workspace is created in the caller's own Project, and there is no
        // parameter to place it elsewhere (#629). Resolve that Project with the
        // same resolver the access layer uses: creation used to fall back to the
        // Default Project whenever the caller had no session, while access fails
        // closed to global links for exactly that caller, so the new Workspace
        // was registered into a Project the creator was not in -- invisible to
        // workspace_list and undeletable by the id workspace_create had just
        // handed back. That guard stays; only the cross-project id has gone, so
        // a caller with no Project context is now told to move rather than to
        // name one.
        const callerProjectId = resolveWorkspaceCallerProjectId(context);
        if (!callerProjectId) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "project_context_required",
                  message:
                    "This caller has no Project context, so a new workspace would be unreachable to it. Create it from a chat that is in a Project.",
                }),
              },
            ],
          };
        }
        const projectIds = resolveCreationProjectIds({ projectId: callerProjectId });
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
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  workspaceId: ws.id,
                  localPath: ws.localPath,
                  name: ws.name,
                  slug: ws.slug,
                  message: `Workspace '${ws.name}' created at ${ws.localPath}`,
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
              type: "text",
              text: JSON.stringify({
                error: "workspace_create_failed",
                message: (error as Error).message,
              }),
            },
          ],
        };
      }
    },
  };
}
