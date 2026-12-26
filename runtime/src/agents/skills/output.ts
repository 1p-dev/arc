import type { ResolvedSkill } from "./resolution.js";
import type { SearchableSkill } from "./sync.js";

/** Public location metadata for a searchable skill. Project storage stays internal. */
export function publicSkillLocationFields(
  skill: SearchableSkill,
): { path: string } | { projectId?: string; library?: "skills" | "skill-data" } {
  if (!skill.isProjectLocal) {
    return { path: skill.path };
  }
  return {
    ...(skill.projectId ? { projectId: skill.projectId } : {}),
    ...(skill.projectLibrary ? { library: skill.projectLibrary } : {}),
  };
}

/** Compact context-search label. Storage paths do not belong in result rows. */
export function formatSearchableSkillLocation(skill: SearchableSkill): string {
  if (!skill.isProjectLocal) {
    return skill.name;
  }
  const library = skill.projectLibrary ?? "skills";
  const project = skill.projectId ? `; project ${skill.projectId}` : "";
  return `${skill.name} [project/${library}${project}]`;
}

/** Source line for skills_load. Non-project output retains its established path detail. */
export function formatResolvedSkillSource(skill: ResolvedSkill): string {
  if (!skill.projectId) {
    return `Source: ${skill.source} (\`${skill.skillFile}\`)`;
  }
  return `Source: ${skill.source} (project ${skill.projectId})`;
}
