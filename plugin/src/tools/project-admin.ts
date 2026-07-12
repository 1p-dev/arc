import {
  createProject,
  deleteProject,
  listProjects,
  resolveProjectIdByIdOrName,
  updateProject,
} from "../projects.js";

function required(value: unknown, error: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(error);
  return value.trim();
}

export function createProjectAdminTool() {
  return {
    name: "project_admin",
    label: "Manage Projects",
    description:
      "Create, rename, describe, or delete projects. Operator-only. Delete is the final step after an inspected, explicitly confirmed migration/deletion plan; remaining orphaned members and chats move to Default Project. Default Project itself cannot be renamed or deleted.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "update", "delete"] },
        project: { type: "string", description: "Project id or exact name for update/delete." },
        name: { type: "string", description: "Name for create, or replacement name for update." },
        description: { type: "string", description: "Description for create/update. Blank clears it." },
      },
      required: ["action"],
    },
    async execute(_id: string, raw: Record<string, unknown>) {
      try {
        const action = required(raw.action, "project_action_required");
        if (action === "create") {
          const project = createProject({
            name: required(raw.name, "project_name_required"),
            description: typeof raw.description === "string" ? raw.description : null,
          });
          return { content: [{ type: "text" as const, text: JSON.stringify({ project }, null, 2) }] };
        }
        const projectId = resolveProjectIdByIdOrName(required(raw.project, "project_id_required"));
        if (action === "update") {
          const project = updateProject(projectId, {
            ...(typeof raw.name === "string" ? { name: raw.name } : {}),
            ...(raw.description === null || typeof raw.description === "string"
              ? { description: raw.description as string | null }
              : {}),
          });
          return { content: [{ type: "text" as const, text: JSON.stringify({ project }, null, 2) }] };
        }
        if (action !== "delete") throw new Error("invalid_project_action");
        deleteProject(projectId);
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ deleted: projectId, projects: listProjects() }, null, 2) }],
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
