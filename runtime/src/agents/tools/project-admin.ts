import {
  INITIALS_COLOR_PAIR_NAMES,
  formatInitialsAvatarValue,
  isInitialsColorPairName,
  normalizeInitialsHex,
  normalizeInitialsLetters,
  parseInitialsAvatarValue,
  type InitialsColor,
} from "../../canon/initials-avatar.js";
import { projectParentInvalid, projectRefusalAnswer } from "../../projects/project-refusal.js";
import {
  createProvisionedProject,
  ensureProjectDefaults,
  setManagedProjectDefaultWorkspace,
} from "../../projects/setup.js";
import {
  countProjects,
  deleteProject,
  reconcileRequiredAgentProjectLinks,
  resolveProjectIdByIdOrName,
  updateProject,
  type Project,
  type ProjectAvatar,
} from "../../projects/store.js";
import { repairRequiredSystemAgentTags } from "../tags/store.js";

function required(value: unknown, error: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(error);
  }
  return value.trim();
}

function parseInitialsInput(raw: Record<string, unknown>, hasInitialsFields: boolean): ProjectAvatar {
  if (!hasInitialsFields) {
    if (raw.avatar_value === undefined || raw.avatar_value === null) {
      return { kind: "initials" };
    }
    if (typeof raw.avatar_value !== "string") {
      throw new Error("invalid_project_avatar_initials");
    }
    if (!raw.avatar_value.trim()) {
      return { kind: "initials" };
    }
    const value = formatInitialsAvatarValue(parseInitialsAvatarValue(raw.avatar_value));
    if (!value) {
      throw new Error("invalid_project_avatar_initials");
    }
    return { kind: "initials", value };
  }
  let text: string | undefined;
  if (raw.avatar_letters !== undefined) {
    if (typeof raw.avatar_letters !== "string") {
      throw new Error("invalid_project_avatar_letters");
    }
    if (raw.avatar_letters.trim()) {
      text = normalizeInitialsLetters(raw.avatar_letters) ?? undefined;
      if (!text) {
        throw new Error("invalid_project_avatar_letters");
      }
    }
  }
  const hasColor = raw.avatar_color !== undefined;
  const hasBg = raw.avatar_background !== undefined;
  const hasFg = raw.avatar_foreground !== undefined;
  if ((hasColor && (hasBg || hasFg)) || hasBg !== hasFg) {
    throw new Error("invalid_project_avatar_color");
  }
  let color: InitialsColor | undefined;
  if (hasColor) {
    if (typeof raw.avatar_color !== "string") {
      throw new Error("invalid_project_avatar_color");
    }
    const name = raw.avatar_color.trim().toLowerCase();
    if (name) {
      if (!isInitialsColorPairName(name)) {
        throw new Error("invalid_project_avatar_color");
      }
      color = { kind: "pair", name };
    }
  } else if (hasBg && hasFg) {
    const bg = normalizeInitialsHex(raw.avatar_background);
    const fg = normalizeInitialsHex(raw.avatar_foreground);
    if (!bg || !fg) {
      throw new Error("invalid_project_avatar_color");
    }
    color = { kind: "custom", bg, fg };
  }
  const value = formatInitialsAvatarValue({ ...(text ? { text } : {}), ...(color ? { color } : {}) });
  return value ? { kind: "initials", value } : { kind: "initials" };
}

function avatarInput(raw: Record<string, unknown>): ProjectAvatar | undefined {
  const hasInitialsFields =
    raw.avatar_letters !== undefined ||
    raw.avatar_color !== undefined ||
    raw.avatar_background !== undefined ||
    raw.avatar_foreground !== undefined;
  if (!("avatar_kind" in raw) && !("avatar_value" in raw) && !hasInitialsFields) {
    return undefined;
  }
  const kind =
    raw.avatar_kind === undefined && hasInitialsFields
      ? "initials"
      : required(raw.avatar_kind, "project_avatar_kind_required");
  if (kind === "initials") {
    return parseInitialsInput(raw, hasInitialsFields);
  }
  if (hasInitialsFields) {
    throw new Error("invalid_project_avatar_kind");
  }
  if (kind === "default") {
    return { kind };
  }
  if (kind === "icon") {
    return { kind, value: required(raw.avatar_value, "project_avatar_value_required") };
  }
  throw new Error("invalid_project_avatar_kind");
}

function describeAvatar(avatar: ProjectAvatar): Record<string, unknown> {
  if (avatar.kind !== "initials") {
    return avatar;
  }
  const parsed = parseInitialsAvatarValue(avatar.value);
  if (!parsed) {
    return { kind: "initials" };
  }
  return {
    kind: "initials",
    ...(parsed.text ? { letters: parsed.text } : {}),
    ...(parsed.color?.kind === "pair"
      ? { color: parsed.color.name }
      : parsed.color?.kind === "custom"
        ? { background: parsed.color.bg, foreground: parsed.color.fg }
        : {}),
  };
}

/**
 * The `parent` param: a project id or exact name, or an empty string for top
 * level. Undefined leaves the parent alone. A name that matches no project is
 * `project_parent_invalid`, not `project_not_found`, so the caller can tell the
 * parent from the project being changed.
 */
function parentInput(raw: Record<string, unknown>): string | null | undefined {
  if (raw.parent === undefined) {
    return undefined;
  }
  if (typeof raw.parent !== "string") {
    throw projectParentInvalid();
  }
  const value = raw.parent.trim();
  if (!value) {
    return null;
  }
  try {
    return resolveProjectIdByIdOrName(value);
  } catch (error) {
    if (error instanceof Error && error.message === "project_not_found") {
      throw projectParentInvalid();
    }
    throw error;
  }
}

/**
 * The answer of every write action, built here so that none of them echoes a
 * list: the projects it changed (id, name, parent), what else it did, and how
 * many projects there are now. `project_list` is how to read the list.
 */
function written(
  action: string,
  projects: Array<Pick<Project, "id" | "name" | "parentId"> & { avatar?: ProjectAvatar }>,
  extra: Record<string, unknown> = {},
) {
  const body = {
    ok: true,
    action,
    projects: projects.map(({ id, name, parentId, avatar }) => ({
      id,
      name,
      parentId,
      ...(avatar ? { avatar: describeAvatar(avatar) } : {}),
    })),
    totalProjects: countProjects(),
    ...extra,
  };
  return { content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }] };
}

export type ProjectAdminResourceRepair = (requiredAgentIds: string[]) => Promise<Record<string, unknown>>;

export function createProjectAdminTool(
  options: {
    repairRequiredAgentResources?: ProjectAdminResourceRepair;
  } = {},
) {
  return {
    name: "project_admin",
    label: "Manage Projects",
    description:
      "Create, rename, describe, set a parent, avatar or default Workspace for, delete, or repair required defaults for projects. Operator-only. A project has at most one parent and a tree is at most three levels deep; a move takes the project's sub-projects with it. Default Project can neither have a parent nor be one, and a project with sub-projects cannot be deleted until they are moved. Creation provisions a standalone default Workspace linked with manage access and deliberately leaves it without Fold; Memory Spaces are the normal semantic knowledge layer. It automatically includes main, protected System agents and the removable general agent. set_default_workspace accepts an existing Workspace id, slug or exact name only when it is standalone and already has manage access in the Project; omit workspace to provision or repair a missing canonical default. When inspection finds drift, main may run the idempotent repair_defaults action; it restores required tags, membership, Project defaults, then checks required agent Workspace and primary Memory setup without changing ordinary project or shared-resource links. Delete is the final step after an inspected, explicitly confirmed migration/deletion plan; remaining orphaned members and chats move to Default Project. Delete takes one project per call and answers briefly: the project, how many chats and which members moved to Default Project, and how many projects remain. Every write answers that briefly; read the list with project_list (name_prefix and compact find what to delete). Default Project itself cannot be renamed or deleted.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "update", "set_default_workspace", "delete", "repair_defaults"] },
        project: {
          type: "string",
          description: "Project id or exact name for update, default Workspace selection, or delete.",
        },
        workspace: {
          type: "string",
          description:
            "Workspace UUID, slug or exact name for set_default_workspace. Omit to provision or repair a missing canonical Project Workspace.",
        },
        name: { type: "string", description: "Name for create, or replacement name for update." },
        parent: {
          type: "string",
          description:
            "Parent project id or exact name for create or update. An empty string makes the project top level; omit it to leave the parent as it is.",
        },
        description: { type: "string", description: "Description for create/update. Blank clears it." },
        avatar_kind: {
          type: "string",
          enum: ["default", "icon", "initials"],
          description: "Avatar style for create/update. Uploaded images are selected through the Manage Project UI.",
        },
        avatar_value: {
          type: "string",
          description: "Required for icon avatars: a local lucide:<name> or Iconify mdi:/ph:/tabler: icon id.",
        },
        avatar_letters: {
          type: "string",
          description:
            "For initials avatars: 1 or 2 letters or digits (no signs or emoji). Omit for automatic letters.",
        },
        avatar_color: {
          type: "string",
          enum: [...INITIALS_COLOR_PAIR_NAMES],
          description:
            "For initials avatars: one of the twelve named color pairs. Omit for the automatic tint, or pass avatar_background and avatar_foreground instead.",
        },
        avatar_background: {
          type: "string",
          description:
            "For initials avatars: custom background color as #rrggbb. Must be paired with avatar_foreground.",
        },
        avatar_foreground: {
          type: "string",
          description: "For initials avatars: custom letters color as #rrggbb. Must be paired with avatar_background.",
        },
      },
      required: ["action"],
    },
    async execute(_id: string, raw: Record<string, unknown>) {
      try {
        const action = required(raw.action, "project_action_required");
        if (action === "repair_defaults") {
          const repair = reconcileRequiredAgentProjectLinks({
            systemAgentIds: repairRequiredSystemAgentTags(),
          });
          const requiredAgentIds = ["main", ...repair.systemAgentIds];
          let resources: Record<string, unknown> | null = null;
          const projectDefaults = await ensureProjectDefaults();
          if (options.repairRequiredAgentResources) {
            try {
              resources = await options.repairRequiredAgentResources(requiredAgentIds);
            } catch (error) {
              resources = {
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              };
            }
          }
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    ok: true,
                    repaired: true,
                    mainLinksRestored: repair.primaryLinksAdded,
                    systemAgents: repair.systemAgentIds,
                    projectDefaults,
                    resources,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        if (action === "create") {
          const avatar = avatarInput(raw);
          const result = await createProvisionedProject({
            name: required(raw.name, "project_name_required"),
            description: typeof raw.description === "string" ? raw.description : null,
            ...(avatar ? { avatar } : {}),
            parentId: parentInput(raw) ?? null,
          });
          return written("create", [result.project], {
            defaultWorkspace: { id: result.defaultWorkspace.id, name: result.defaultWorkspace.name },
            workspaceCreated: result.workspaceCreated,
          });
        }
        const projectId = resolveProjectIdByIdOrName(required(raw.project, "project_id_required"));
        if (action === "set_default_workspace") {
          const result = await setManagedProjectDefaultWorkspace({
            project: projectId,
            ...(typeof raw.workspace === "string" && raw.workspace.trim() ? { workspace: raw.workspace.trim() } : {}),
          });
          return written("set_default_workspace", [result.project], {
            defaultWorkspace: { id: result.defaultWorkspace.id, name: result.defaultWorkspace.name },
            workspaceCreated: result.workspaceCreated,
          });
        }
        if (action === "update") {
          const avatar = avatarInput(raw);
          const parentId = parentInput(raw);
          const project = updateProject(projectId, {
            ...(typeof raw.name === "string" ? { name: raw.name } : {}),
            ...(raw.description === null || typeof raw.description === "string"
              ? { description: raw.description }
              : {}),
            ...(avatar ? { avatar } : {}),
            ...(parentId !== undefined ? { parentId } : {}),
          });
          return written("update", [project]);
        }
        if (action !== "delete") {
          throw new Error("invalid_project_action");
        }
        const { sessionsMoved, movedToDefault, ...deleted } = deleteProject(projectId);
        return written("delete", [deleted], { sessionsMoved, movedToDefault });
      } catch (error) {
        // A tree refusal carries its sentence, and project_has_children the
        // children to move first.
        const answer = projectRefusalAnswer(error) ?? { error: error instanceof Error ? error.message : String(error) };
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ ok: false, ...answer }) }],
          isError: true,
        };
      }
    },
  };
}
