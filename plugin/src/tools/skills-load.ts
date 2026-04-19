/**
 * skills_load -- load a skill by exact name.
 *
 * Resolution order:
 *   1. Workspace-local SKILL.md (agent workspace, depth 1-2)
 *   2. ~/.openclaw/skills/<name>/SKILL.md   (global synced skills)
 *   3. ~/.openclaw/skill-data/<name>/SKILL.md (child skills)
 *
 * On hit: returns the raw SKILL.md with a one-line source header.
 * On miss: runs fuzzy search and returns a markdown list of suggestions
 * so the agent can retry with one of the exact names.
 *
 * This tool does NOT promote the skill into the system prompt. Use
 * skills_promote for that.
 */

import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import { searchSkills } from "../skills-sync.js";
import { resolveAgentSkillRole } from "../agent-role.js";
import { resolveEffectiveHintedSkills } from "../prompt-config.js";

async function readIfExists(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, "utf-8");
  } catch {
    return null;
  }
}

/** Parse the `name:` field from SKILL.md frontmatter. */
function parseName(content: string): string | undefined {
  const norm = content.replace(/\r\n/g, "\n");
  const m = norm.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return undefined;
  const fm = m[1];
  const quoted = fm.match(/^name:\s*["']([^"'\n]+)["']/m);
  if (quoted) return quoted[1].trim();
  const unquoted = fm.match(/^name:\s*(.+)/m);
  return unquoted?.[1]?.trim();
}

/** Scan an agent workspace for a SKILL.md matching the given name. */
async function findWorkspaceSkill(
  workspaceDir: string,
  skillName: string,
): Promise<{ filePath: string; content: string } | null> {
  async function scan(dir: string, depth: number): Promise<{ filePath: string; content: string } | null> {
    if (depth > 2) return null;
    let entries: { name: string; isDirectory: () => boolean }[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === skillName) {
          const sf = path.join(full, "SKILL.md");
          const content = await readIfExists(sf);
          if (content) return { filePath: sf, content };
        }
        const nested = await scan(full, depth + 1);
        if (nested) return nested;
      } else if (e.name === "SKILL.md" && depth > 0) {
        const content = await readIfExists(full);
        if (content && parseName(content) === skillName) {
          return { filePath: full, content };
        }
      }
    }
    return null;
  }
  return scan(workspaceDir, 0);
}

function formatHit(name: string, source: string, filePath: string, content: string): string {
  return `# Skill: ${name}\nSource: ${source} (\`${filePath}\`)\n\n${content}`;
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
      "Load a skill by exact name. If found, returns the full SKILL.md content. If not, returns a list of closest-matching skills with their exact names and paths so you can retry. Workspace-local skills take precedence over global skills.",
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

      if (workspaceDir) {
        const hit = await findWorkspaceSkill(workspaceDir, name);
        if (hit) return formatHit(name, "workspace", hit.filePath, hit.content);
      }

      const home = os.homedir();
      // Role-specific dir before the universal one -- a role-scoped skill
      // with the same name as a universal one (rare) should still resolve
      // to the role version for the caller.
      if (agentRole) {
        const rolePath = path.join(home, ".openclaw", `skills-${agentRole}`, name, "SKILL.md");
        const roleContent = await readIfExists(rolePath);
        if (roleContent) return formatHit(name, `global/${agentRole}`, rolePath, roleContent);
      }

      const globalPath = path.join(home, ".openclaw", "skills", name, "SKILL.md");
      const globalContent = await readIfExists(globalPath);
      if (globalContent) return formatHit(name, "global", globalPath, globalContent);

      const childPath = path.join(home, ".openclaw", "skill-data", name, "SKILL.md");
      const childContent = await readIfExists(childPath);
      if (childContent) return formatHit(name, "child", childPath, childContent);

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
