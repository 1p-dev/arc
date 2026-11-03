import { listProjectAncestors } from "../../projects/ancestry.js";
import { listProjectSkills, resolveProjectSkill } from "../../projects/skills-store.js";
import { getProject, getSessionProjectId, resolveProjectIdByIdOrName } from "../../projects/store.js";
import {
  projectSkillScope,
  readScopeInheritedSkills,
  type InheritedProjectSkill,
} from "../skills/project-skill-scope.js";

function projectIdFor(raw: Record<string, unknown>, sessionKey?: string): string {
  if (typeof raw.project === "string" && raw.project.trim()) {
    return resolveProjectIdByIdOrName(raw.project.trim());
  }
  if (!sessionKey) {
    throw new Error("project_or_session_required");
  }
  return getSessionProjectId(sessionKey);
}

/**
 * The skills this project inherits from the levels above it, each marked with
 * the project that owns it and, when a nearer level's same-named skill wins a
 * load here, that project. The project's own skills are listed apart, so a
 * caller that works on what the project owns (the delete workflow) never
 * mistakes a parent's skill for one of them.
 */
async function inheritedSkills(projectId: string) {
  const names = new Map(listProjectAncestors(projectId).map((ancestor) => [ancestor.id, ancestor.name]));
  names.set(projectId, getProject(projectId)?.name ?? projectId);
  const owner = (id: string) => ({ projectId: id, projectName: names.get(id) ?? id });
  return (await readScopeInheritedSkills(projectSkillScope({ projectId }))).map(
    ({ shadowedBy, ...skill }: InheritedProjectSkill) => ({
      ...owner(skill.projectId),
      library: skill.library,
      name: skill.name,
      visibility: skill.visibility,
      updatedAt: skill.updatedAt,
      ...(shadowedBy ? { shadowedBy: owner(shadowedBy) } : {}),
    }),
  );
}

function result(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

export function createProjectSkillsTool(sessionKey?: string) {
  return {
    name: "project_skills",
    label: "Project Skills",
    description:
      "List or inspect skills owned by a project. Omit project to use this chat's current project. Project skills take precedence over same-named shared and agent skills. A sub-project also gets the skills of the levels above it, listed under `inherited` with the project that owns each: they are found and loaded like its own, never always-loaded or hinted, and a nearer level's same-named skill wins (`shadowedBy`). Use skills_load to load a returned skill's body and notes.",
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
          const skills = await listProjectSkills(projectId);
          const inherited = await inheritedSkills(projectId);
          return result({ projectId, skills, ...(inherited.length > 0 ? { inherited } : {}) });
        }
        if (action !== "get") {
          throw new Error("invalid_project_skills_action");
        }
        if (typeof raw.skill !== "string" || !raw.skill.trim()) {
          throw new Error("project_skill_name_required");
        }
        const name = raw.skill.trim();
        const skill = await resolveProjectSkill(projectId, name);
        if (!skill) {
          // The nearest level's copy is the one a load here resolves.
          const inherited = (await inheritedSkills(projectId)).find((entry) => entry.name === name);
          if (!inherited) {
            throw new Error("project_skill_not_found");
          }
          return result({ skill: { ...inherited, inherited: true } });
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
