import { listProjectSkills, resolveProjectSkill } from "../../projects/skills-store.js";
import { getSessionProjectId, resolveProjectIdByIdOrName } from "../../projects/store.js";

function projectIdFor(raw: Record<string, unknown>, sessionKey?: string): string {
  if (typeof raw.project === "string" && raw.project.trim()) {
    return resolveProjectIdByIdOrName(raw.project.trim());
  }
  if (!sessionKey) {
    throw new Error("project_or_session_required");
  }
  return getSessionProjectId(sessionKey);
}

function result(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

export function createProjectSkillsTool(sessionKey?: string) {
  return {
    name: "project_skills",
    label: "Project Skills",
    description:
      "List or inspect skills owned by a project. Omit project to use this chat's current project. Project skills take precedence over same-named shared and agent skills. Use skills_load to load a returned skill's body and notes.",
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["list", "get"] },
        project: { type: "string", description: "Project id or exact name. Defaults to the current chat project." },
        skill: { type: "string", description: "Exact skill name, required for get." },
      },
    },
    async execute(_id: string, raw: Record<string, unknown>) {
      try {
        const projectId = projectIdFor(raw, sessionKey);
        const action = raw.action;
        if (action === "list") {
          return result({ projectId, skills: await listProjectSkills(projectId) });
        }
        if (action !== "get") {
          throw new Error("invalid_project_skills_action");
        }
        if (typeof raw.skill !== "string" || !raw.skill.trim()) {
          throw new Error("project_skill_name_required");
        }
        const skill = await resolveProjectSkill(projectId, raw.skill.trim());
        if (!skill) {
          throw new Error("project_skill_not_found");
        }
        return result({
          skill: {
            projectId: skill.projectId,
            library: skill.library,
            name: skill.name,
            visibility: skill.visibility,
            updatedAt: skill.updatedAt,
          },
        });
      } catch (error) {
        return {
          ...result({ ok: false, error: error instanceof Error ? error.message : String(error) }),
          isError: true,
        };
      }
    },
  };
}
