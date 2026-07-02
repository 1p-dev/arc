/**
 * Skill resolution -- finds the on-disk directory for a named skill.
 *
 * Resolution order matches skills_load:
 *   1. Workspace-local SKILL.md (depth 1-2 under the agent workspace)
 *   2. ~/.openclaw/skills-<role>/<name>/SKILL.md   (role-scoped)
 *   3. ~/.openclaw/skills/<name>/SKILL.md          (global synced)
 *   4. ~/.openclaw/skill-data/<name>/SKILL.md      (child skills)
 *
 * Returns the directory plus the parsed SKILL.md content so callers don't
 * have to reread it. Used by skills_load (display) and save_memory (write
 * NOTES.md alongside the skill).
 */

import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import { resolveAgentSkillRole } from "./agent-role.js";
import { getCustomSkillsDir } from "./openclaw-paths.js";

export interface ResolvedSkill {
  /** Directory containing SKILL.md and any sibling files like NOTES.md. */
  dir: string;
  /** Absolute path to SKILL.md. */
  skillFile: string;
  /** Raw SKILL.md content. */
  content: string;
  /** Human label for where the skill came from (e.g. "workspace", "global", "global/main", "child"). */
  source: string;
}

async function readIfExists(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, "utf-8");
  } catch {
    return null;
  }
}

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

async function findWorkspaceSkill(
  workspaceDir: string,
  skillName: string,
): Promise<{ dir: string; content: string } | null> {
  async function scan(dir: string, depth: number): Promise<{ dir: string; content: string } | null> {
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
          if (content) return { dir: full, content };
        }
        const nested = await scan(full, depth + 1);
        if (nested) return nested;
      } else if (e.name === "SKILL.md" && depth > 0) {
        const content = await readIfExists(full);
        if (content && parseName(content) === skillName) {
          return { dir: path.dirname(full), content };
        }
      }
    }
    return null;
  }
  return scan(workspaceDir, 0);
}

export async function resolveSkill(
  skillName: string,
  workspaceDir?: string,
  agentId?: string,
): Promise<ResolvedSkill | null> {
  if (workspaceDir) {
    const hit = await findWorkspaceSkill(workspaceDir, skillName);
    if (hit) {
      return {
        dir: hit.dir,
        skillFile: path.join(hit.dir, "SKILL.md"),
        content: hit.content,
        source: "workspace",
      };
    }
  }

  const home = os.homedir();
  const agentRole = agentId ? resolveAgentSkillRole(agentId) ?? undefined : undefined;

  if (agentRole) {
    const roleDir = path.join(home, ".openclaw", `skills-${agentRole}`, skillName);
    const content = await readIfExists(path.join(roleDir, "SKILL.md"));
    if (content) {
      return {
        dir: roleDir,
        skillFile: path.join(roleDir, "SKILL.md"),
        content,
        source: `global/${agentRole}`,
      };
    }
  }

  // Instance custom-skills (shared across this instance's agents). Precedence:
  // workspace-local > role > custom > global/bundled > child.
  const customDir = path.join(getCustomSkillsDir(), skillName);
  const customContent = await readIfExists(path.join(customDir, "SKILL.md"));
  if (customContent) {
    return {
      dir: customDir,
      skillFile: path.join(customDir, "SKILL.md"),
      content: customContent,
      source: "custom",
    };
  }

  const globalDir = path.join(home, ".openclaw", "skills", skillName);
  const globalContent = await readIfExists(path.join(globalDir, "SKILL.md"));
  if (globalContent) {
    return {
      dir: globalDir,
      skillFile: path.join(globalDir, "SKILL.md"),
      content: globalContent,
      source: "global",
    };
  }

  const childDir = path.join(home, ".openclaw", "skill-data", skillName);
  const childContent = await readIfExists(path.join(childDir, "SKILL.md"));
  if (childContent) {
    return {
      dir: childDir,
      skillFile: path.join(childDir, "SKILL.md"),
      content: childContent,
      source: "child",
    };
  }

  return null;
}

/**
 * Workspace-only skill resolution. For JAILED (sandboxed) agents, which may load
 * ONLY their own `<workspace>/skills/` skills -- never global / role / custom /
 * child. Returns null for anything outside the workspace (the caller renders it
 * as a miss). Same host-side read as the workspace branch of resolveSkill; no
 * fs-bridge needed (a jailed agent's pack skills are installed host-side under
 * ~/.openclaw/workspaces/<id>/skills/).
 */
export async function resolveWorkspaceSkill(
  skillName: string,
  workspaceDir?: string,
): Promise<ResolvedSkill | null> {
  if (!workspaceDir) return null;
  const hit = await findWorkspaceSkill(workspaceDir, skillName);
  if (!hit) return null;
  return {
    dir: hit.dir,
    skillFile: path.join(hit.dir, "SKILL.md"),
    content: hit.content,
    source: "workspace",
  };
}

/** Read the NOTES.md sibling of a resolved skill, or null if absent. */
export async function readSkillNotes(skillDir: string): Promise<string | null> {
  return readIfExists(path.join(skillDir, "NOTES.md"));
}
