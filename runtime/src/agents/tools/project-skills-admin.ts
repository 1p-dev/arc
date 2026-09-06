import {
  copyProjectSkill,
  createProjectSkill,
  deleteProjectSkillPermanently,
  moveProjectSkill,
  readProjectSkillsConfig,
  restoreTrashedProjectSkill,
  setProjectSkillVisibility,
  trashProjectSkill,
  updateProjectSkill,
  type ProjectSkillFileInput,
  type ProjectSkillLibrary,
  type ProjectSkillRef,
  type ProjectSkillVisibility,
} from "../../projects/skills-store.js";
import { getSessionProjectId, resolveProjectIdByIdOrName } from "../../projects/store.js";

function required(value: unknown, code: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(code);
  }
  return value.trim();
}

function library(value: unknown, fallback: ProjectSkillLibrary = "skills"): ProjectSkillLibrary {
  if (value == null || value === "") {
    return fallback;
  }
  if (value === "skills" || value === "skill-data") {
    return value;
  }
  throw new Error("invalid_project_skill_library");
}

function resolveProject(value: unknown, sessionKey?: string): string {
  if (typeof value === "string" && value.trim()) {
    return resolveProjectIdByIdOrName(value.trim());
  }
  if (!sessionKey) {
    throw new Error("project_or_session_required");
  }
  return getSessionProjectId(sessionKey);
}

function files(value: unknown): ProjectSkillFileInput[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("project_skill_files_required");
  }
  return value.map((item) => {
    const raw = item as { path?: unknown; content?: unknown; encoding?: unknown };
    const filePath = required(raw.path, "project_skill_file_path_required");
    if (typeof raw.content !== "string") {
      throw new Error("project_skill_file_content_required");
    }
    const content = raw.content;
    if (raw.encoding != null && raw.encoding !== "utf8" && raw.encoding !== "base64") {
      throw new Error("invalid_project_skill_file_encoding");
    }
    return {
      filePath,
      content: raw.encoding === "base64" ? Buffer.from(content, "base64") : content,
    };
  });
}

function ref(raw: Record<string, unknown>, sessionKey?: string): ProjectSkillRef {
  return {
    projectId: resolveProject(raw.project, sessionKey),
    library: library(raw.library),
    name: required(raw.skill, "project_skill_name_required"),
  };
}

function destinationRef(raw: Record<string, unknown>): ProjectSkillRef {
  return {
    projectId: resolveProject(required(raw.destination_project, "destination_project_required")),
    library: library(raw.destination_library, library(raw.library)),
    name:
      typeof raw.destination_skill === "string" && raw.destination_skill.trim()
        ? raw.destination_skill.trim()
        : required(raw.skill, "project_skill_name_required"),
  };
}

/**
 * Force is the operator's mark. A forced skill has its whole SKILL.md injected
 * into every call on the project, so an agent that grants itself one spends the
 * operator's tokens on every turn that follows. The platform has no generic
 * approval a tool can raise for it -- `exec.approval.*` is exec-shaped and
 * `operator_ask` answers in prose -- so this tool refuses and names the route.
 * Deliberately no argument grants it: a flag the caller sets is the caller's
 * word, not the operator's confirmation. The operator's own path, the
 * `project.skills.set_visibility` RPC behind project settings, is unchanged.
 */
function assertForceIsTheOperators(visibility: unknown, name: string): void {
  if (visibility !== "force") {
    return;
  }
  throw new Error(
    `project_skill_force_requires_operator: forcing "${name}" loads its whole SKILL.md into every call on this project, roughly 200-2000 tokens each turn. No argument to this tool is the operator's confirmation. Ask with operator_ask, then have the operator set Always loaded for the skill in project settings.`,
  );
}

/**
 * The hint budget, from the same cost model: an agent's whole hint list is ten
 * skills and each hint spends 15-30 tokens of every prompt, so a project that
 * hints everything eats the budget the agent needs for its own. Agents drift
 * into this rather than decide it -- one more hint always looks free on the
 * turn it is set -- so the tool counts. Re-marking a skill that is already
 * hinted adds nothing to the prompt and is not refused. The operator's project
 * settings are not limited; this is the agent's door alone.
 */
const PROJECT_HINT_CEILING = 10;

async function assertHintFitsTheBudget(visibility: unknown, target: ProjectSkillRef): Promise<void> {
  if (visibility !== "hint" || target.library !== "skills") {
    return;
  }
  const { hinted } = await readProjectSkillsConfig(target.projectId);
  if (hinted.includes(target.name) || hinted.length < PROJECT_HINT_CEILING) {
    return;
  }
  throw new Error(
    `project_skill_hint_ceiling_reached: this project already hints ${hinted.length} skills (${hinted.join(", ")}), and each one spends 15-30 tokens of every prompt on the project. Demote one to search with set_visibility before hinting "${target.name}", or ask the operator which of them earns the space.`,
  );
}

function result(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

export function createProjectSkillsAdminTool(sessionKey?: string) {
  return {
    name: "project_skills_admin",
    label: "Manage Project Skills",
    description:
      "Operator-only project skill lifecycle management: create, update, copy, move, change visibility, trash, restore, or permanently delete. Omit project to use the current chat project. Project skill names cannot shadow protected nano-* skills. Visibility is prompt budget rather than preference: leave a new skill searchable unless the operator asked for more.",
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["create", "update", "copy", "move", "set_visibility", "trash", "restore", "delete_permanently"],
        },
        project: { type: "string", description: "Source project id/name. Defaults to this chat's project." },
        skill: { type: "string", description: "Source skill name." },
        library: { type: "string", enum: ["skills", "skill-data"] },
        files: {
          type: "array",
          items: {
            type: "object",
            required: ["path", "content"],
            properties: {
              path: { type: "string" },
              content: { type: "string" },
              encoding: { type: "string", enum: ["utf8", "base64"] },
            },
          },
          description:
            "Complete replacement bundle for create/update. Must include SKILL.md. A root NOTES.md holds only concise reusable guidance and is capped at 4 KiB persisted UTF-8; keep job facts and history in the task/session record.",
        },
        visibility: {
          type: "string",
          enum: ["force", "hint", "search", "routed"],
          description:
            "Required for set_visibility. Optional on create and update, where it is applied as part of the write; omit it to keep the default (search for skills, routed for skill-data) on create and the current mark on update. Routed belongs to skill-data and to nothing else. Spend it with care: search costs nothing until an agent searches and suits nearly every skill; hint spends roughly 15-30 tokens of every prompt on this project, so it is for the few skills an agent must know about without searching, and ten hinted skills is the project ceiling; force injects the whole SKILL.md into every call, roughly 200-2000 tokens each turn, so it needs the operator's confirmation -- ask with operator_ask and have the operator set Always loaded in project settings.",
        },
        destination_project: { type: "string" },
        destination_skill: { type: "string" },
        destination_library: { type: "string", enum: ["skills", "skill-data"] },
        trash_id: { type: "string" },
      },
    },
    async execute(_id: string, raw: Record<string, unknown>) {
      try {
        const action = required(raw.action, "project_skill_action_required");
        if (action === "restore") {
          const trashId = required(raw.trash_id, "project_skill_trash_id_required");
          const destination =
            raw.destination_project || raw.destination_skill || raw.destination_library
              ? destinationRef(raw)
              : undefined;
          return result({ skill: await restoreTrashedProjectSkill({ trashId, destination }) });
        }

        const source = ref(raw, sessionKey);
        if (action === "create" || action === "update" || action === "set_visibility") {
          assertForceIsTheOperators(raw.visibility, source.name);
          await assertHintFitsTheBudget(raw.visibility, source);
        }
        if (action === "create" || action === "update") {
          const mutate = action === "create" ? createProjectSkill : updateProjectSkill;
          return result({
            skill: await mutate({
              ...source,
              files: files(raw.files),
              ...(raw.visibility == null ? {} : { visibility: raw.visibility as ProjectSkillVisibility }),
            }),
          });
        }
        if (action === "copy" || action === "move") {
          const mutate = action === "copy" ? copyProjectSkill : moveProjectSkill;
          return result({ skill: await mutate({ source, destination: destinationRef(raw) }) });
        }
        if (action === "set_visibility") {
          const visibility = required(raw.visibility, "project_skill_visibility_required") as ProjectSkillVisibility;
          return result({
            config: await setProjectSkillVisibility({
              projectId: source.projectId,
              name: source.name,
              visibility,
            }),
          });
        }
        if (action === "trash") {
          return result({ trash: await trashProjectSkill(source) });
        }
        if (action === "delete_permanently") {
          await deleteProjectSkillPermanently(source);
          return result({ deleted: source });
        }
        throw new Error("invalid_project_skill_action");
      } catch (error) {
        return {
          ...result({ ok: false, error: error instanceof Error ? error.message : String(error) }),
          isError: true,
        };
      }
    },
  };
}
