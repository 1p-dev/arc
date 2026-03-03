import { workspaceCreate } from "./workspace-manager.js";

export function createWorkspaceCreateTool() {
  return {
    name: "workspace_create",
    label: "Create Workspace",
    description:
      "Create a named workspace directory. Returns the workspace ID and local filesystem path. Use this before cloning a git repo so the system can track and browse the workspace.",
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
        const ws = await workspaceCreate({ name, description, isManual: false });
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
