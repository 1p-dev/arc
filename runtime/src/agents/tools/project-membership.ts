import {
  assertProjectEntityType,
  getSessionProjectId,
  linkEntity,
  listProjectsForEntity,
  resolveProjectIdByIdOrName,
  setEntityProjects,
  unlinkEntity,
  type ProjectEntityType,
} from "../../projects/store.js";

type ProjectMembershipAction = "list" | "add" | "remove" | "set";

function requiredString(value: unknown, error: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(error);
  }
  return value.trim();
}

export function createProjectMembershipTool(sessionKey?: string) {
  return {
    name: "project_membership",
    label: "Project Membership",
    description:
      "Inspect or change which projects an existing agent, job, flow, scheduled task, or contact list belongs to. This is an operator-level write tool. Shared Memory Spaces and standalone Workspaces are managed through context_connections so ownership and use/manage policy are enforced. For add/remove, project defaults to the current chat's project. Jobs and scheduled tasks are reassigned because they can belong to only one project; protected System agents cannot be changed.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "add", "remove", "set"],
          description: "list current memberships; add/remove one project; or set the complete project list.",
        },
        entity_type: {
          type: "string",
          enum: ["agent", "job", "flow", "scheduled_task", "contact_list"],
        },
        entity_id: {
          type: "string",
          description: "Exact entity id. Flow ids use <workspaceId>::<flowName>.",
        },
        project: {
          type: "string",
          description: "Project id or exact name for add/remove. Defaults to the current chat's project.",
        },
        projects: {
          type: "array",
          items: { type: "string" },
          description: "Complete project id/name list for set. An empty list moves the entity to Default Project.",
        },
      },
      required: ["action", "entity_type", "entity_id"],
    },
    async execute(_id: string, raw: Record<string, unknown>) {
      try {
        const action = requiredString(raw.action, "project_action_required") as ProjectMembershipAction;
        if (!["list", "add", "remove", "set"].includes(action)) {
          throw new Error("invalid_project_action");
        }
        const entityType = assertProjectEntityType(raw.entity_type);
        if (entityType === "memory" || entityType === "workspace") {
          throw new Error("context_connections_required_for_project_resource");
        }
        const entityId = requiredString(raw.entity_id, "project_entity_id_required");

        if (action === "add" || action === "remove") {
          const projectValue =
            typeof raw.project === "string" && raw.project.trim()
              ? raw.project.trim()
              : sessionKey
                ? getSessionProjectId(sessionKey)
                : "";
          const projectId = resolveProjectIdByIdOrName(projectValue);
          if (action === "add") {
            linkEntity(entityType, entityId, projectId);
          } else {
            unlinkEntity(entityType, entityId, projectId);
          }
        } else if (action === "set") {
          if (!Array.isArray(raw.projects)) {
            throw new Error("project_ids_required");
          }
          const projectIds = raw.projects.map((value) =>
            resolveProjectIdByIdOrName(requiredString(value, "project_id_required")),
          );
          setEntityProjects(entityType, entityId, projectIds);
        }

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  action,
                  entity_type: entityType,
                  entity_id: entityId,
                  projects: listProjectsForEntity(entityType, entityId),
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
              text: JSON.stringify({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              }),
            },
          ],
          isError: true,
        };
      }
    },
  };
}
