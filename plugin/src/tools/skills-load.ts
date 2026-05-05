/**
 * skills_load -- load a skill by exact name.
 *
 * Resolution order (see ../skill-resolution.ts):
 *   1. Workspace-local SKILL.md (agent workspace, depth 1-2)
 *   2. ~/.openclaw/skills-<role>/<name>/SKILL.md  (role-scoped)
 *   3. ~/.openclaw/skills/<name>/SKILL.md         (global synced)
 *   4. ~/.openclaw/skill-data/<name>/SKILL.md     (child skills)
 *
 * On hit: returns the raw SKILL.md with a one-line source header. If a
 * `NOTES.md` sits next to the SKILL.md, its contents are appended under a
 * `## Skill Notes` section so accumulated lessons surface every time the
 * skill loads.
 *
 * On miss: runs fuzzy search and returns a markdown list of suggestions
 * so the agent can retry with one of the exact names.
 *
 * This tool does NOT promote the skill into the system prompt. Use
 * skills_promote for that.
 */

import { searchSkills } from "../skills-sync.js";
import { resolveAgentSkillRole } from "../agent-role.js";
import { resolveEffectiveHintedSkills } from "../prompt-config.js";
import { resolveSkill, readSkillNotes } from "../skill-resolution.js";

function formatHit(name: string, source: string, filePath: string, content: string, notes: string | null): string {
  const head = `# Skill: ${name}\nSource: ${source} (\`${filePath}\`)\n\n${content}`;
  if (!notes || !notes.trim()) return head;
  const sep = content.endsWith("\n") ? "" : "\n";
  return `${head}${sep}\n## Skill Notes\n\nLessons accumulated from earlier sessions. Treat these as authoritative corrections to the skill body above.\n\n${notes.trim()}\n`;
}

export function createSkillsLoadTool(workspaceDir?: string, agentId?: string) {
  const agentRole = agentId ? resolveAgentSkillRole(agentId) ?? undefined : undefined;
  const hintedSkillsPromise = agentId
    ? resolveEffectiveHintedSkills(agentId, workspaceDir)
    : Promise.resolve(undefined);
  return {
    name: "skills_load",
    label: "Load Skill",
    description:
      "Load a skill by exact name. If found, returns the full SKILL.md content plus any NOTES.md (accumulated lessons) sitting alongside it. If not, returns a list of closest-matching skills with their exact names and paths so you can retry. Workspace-local skills take precedence over global skills.",
    parameters: {
      type: "object",
      required: ["skill"],
      properties: {
        skill: {
          type: "string",
          description:
            "Exact name of the skill to load (e.g. 'frontend-design', 'nano-loop'). Use skills_search first if you only know what capability you need.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const name = typeof params.skill === "string" ? params.skill.trim() : "";
      if (!name) {
        return "skills_load: error | `skill` must be a non-empty string";
      }

      const resolved = await resolveSkill(name, workspaceDir, agentId);
      if (resolved) {
        const notes = await readSkillNotes(resolved.dir);
        return formatHit(name, resolved.source, resolved.skillFile, resolved.content, notes);
      }

      const hintedSkills = await hintedSkillsPromise;
      const suggestions = await searchSkills(name, 8, workspaceDir, agentRole, hintedSkills);
      if (suggestions.length === 0) {
        return [
          `# No skill matched "${name}"`,
          "",
          "No close matches found. Try:",
          "- `skills_search` with a capability description (e.g. \"send email\", \"design a form\")",
          "- `skills_refresh` if you recently installed a skill",
          "- the `skill-catalogue` skill for discovery guidance",
        ].join("\n");
      }

      const lines = suggestions.map((s) => {
        const src = s.isWorkspaceLocal ? "workspace" : s.tier === "deferred" ? "global/deferred" : "global";
        const desc = s.description ? ` — ${s.description}` : "";
        return `- **${s.name}** [${src}]${desc}\n  \`${s.path}\``;
      });

      return [
        `# No skill matched "${name}"`,
        "",
        "Closest matches. Call `skills_load` again with one of these exact names:",
        "",
        ...lines,
      ].join("\n");
    },
  };
}
