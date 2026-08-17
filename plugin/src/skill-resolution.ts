/**
 * Skill resolution -- finds the on-disk directory for a named skill.
 *
 * Resolution order matches skills_load:
 *   1. Active-project skill (skills or routed skill-data)
 *   2. Workspace-local SKILL.md (depth 1-2 under the agent workspace)
 *   3. ~/.openclaw/skills-<role>/<name>/SKILL.md   (role-scoped)
 *   4. Instance custom skill
 *   5. ~/.openclaw/skills/<name>/SKILL.md          (global synced)
 *   6. ~/.openclaw/skill-data/<name>/SKILL.md      (child skills)
 *
 * Returns the directory plus the parsed SKILL.md content so callers don't
 * have to reread it. Used by skills_load (display) and save_memory (as a
 * skill-name typo guard). Skill NOTES.md are NOT resolved here: a
 * project-owned body uses the NOTES.md in its own bundle exclusively, while
 * lower-scope bodies use agent-workspace and shared notes keyed by name. The
 * loader applies that policy through ./skill-notes.ts.
 */

import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import { resolveAgentSkillRole } from "./agent-role.js";
import { getCustomSkillsDir } from "./openclaw-paths.js";
import {
  PASSTHROUGH_AGENT_ID,
  getSessionProjectId,
  listProjectSkills,
  readProjectSkillFile,
  resolveProjectSkill,
  type ProjectSkillMetadata,
} from "./projects.js";

export interface SkillResolutionContext {
  /** Live chat identity. The project is resolved from this on every call. */
  sessionKey?: string;
  /** Explicit project identity for non-chat runtimes such as Flowdown runs. */
  projectId?: string;
  workspaceDir?: string;
  agentId?: string;
  /** Sandboxed agents are deliberately limited to their workspace skills. */
  sandbox?: boolean;
}

export interface SkillResolutionOptions {
  /** Write paths use this so a project resolution fault cannot fall through to shared storage. */
  failClosedOnProjectError?: boolean;
}

export interface ResolvedSkill {
  /** Directory containing SKILL.md and any sibling files like NOTES.md. */
  dir: string;
  /** Absolute path to SKILL.md. */
  skillFile: string;
  /** Raw SKILL.md content. */
  content: string;
  /** Human label for where the skill came from (e.g. "workspace", "global", "global/main", "child"). */
  source: string;
  /** Set only for an active-project skill. */
  projectId?: string;
  /** Set only for an active-project skill. */
  projectLibrary?: ProjectSkillMetadata["library"];
  /** Set only for an active-project skill. */
  projectVisibility?: ProjectSkillMetadata["visibility"];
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

/**
 * Gateway skill-catalog seam (openclaw/plugin-sdk/skill-catalog). When the
 * running gateway ships the catalog, workspace bodies resolve as a pure
 * lookup and the recursive findWorkspaceSkill scan never runs; on an older
 * gateway the import fails once and every call falls back to the legacy scan.
 * Transitional: deleted with the rest of plugin-side resolution once prompt
 * assembly is gateway-native (planning/skills-resolution-rearchitecture).
 */
type CatalogSeam = {
  catalogWorkspaceSkillFileByDir(workspaceDir: string, skillName: string): Promise<string | null>;
};
let catalogSeam: CatalogSeam | false | null = null;

async function workspaceSkillFileViaCatalog(
  workspaceDir: string,
  skillName: string,
): Promise<string | null | undefined> {
  if (catalogSeam === false) return undefined;
  if (catalogSeam === null) {
    try {
      // Variable specifier: invisible to the type-checker and the bundler, so
      // the plugin builds against older gateways; resolution happens at
      // runtime through the plugin's node_modules/openclaw link.
      const specifier = "openclaw/plugin-sdk/skill-catalog";
      catalogSeam = (await import(specifier)) as unknown as CatalogSeam;
    } catch {
      catalogSeam = false;
      return undefined;
    }
  }
  try {
    return await catalogSeam.catalogWorkspaceSkillFileByDir(workspaceDir, skillName);
  } catch {
    return undefined; // catalog fault this call -> legacy scan, stay available
  }
}

/**
 * Hinted-metadata lookup for a skill name the search index does not carry
 * (deliberately, for skill-data children). The catalog holds every source, so
 * a policy list naming a child resolves its description instead of rendering
 * blank with a per-turn WARN. Null when the catalog misses too (real absence)
 * or is unavailable (older gateway).
 */
export async function catalogSkillMeta(
  skillName: string,
): Promise<{ description: string; emoji?: string; path: string } | null> {
  if (catalogSeam === false) return null;
  if (catalogSeam === null) {
    // Reuse the seam loader below; a workspace probe with an empty dir is not
    // valid, so load the module directly here with the same soft failure.
    try {
      const specifier = "openclaw/plugin-sdk/skill-catalog";
      catalogSeam = (await import(specifier)) as unknown as CatalogSeam;
    } catch {
      catalogSeam = false;
      return null;
    }
  }
  try {
    const entry = await (catalogSeam as unknown as {
      catalogResolve(name: string, ctx: object): Promise<{
        description: string;
        emoji?: string;
        skillFile: string;
      } | null>;
    }).catalogResolve(skillName, {});
    return entry
      ? { description: entry.description, emoji: entry.emoji, path: entry.skillFile }
      : null;
  } catch {
    return null;
  }
}

/**
 * Workspace body resolution: catalog lookup first (no traversal; skills/ scope
 * only), legacy recursive scan only when the catalog is unavailable.
 */
async function resolveWorkspaceSkillBody(
  workspaceDir: string,
  skillName: string,
): Promise<{ dir: string; content: string } | null> {
  const viaCatalog = await workspaceSkillFileViaCatalog(workspaceDir, skillName);
  if (viaCatalog !== undefined) {
    if (viaCatalog === null) return null;
    const content = await readIfExists(viaCatalog);
    return content ? { dir: path.dirname(viaCatalog), content } : null;
  }
  return findWorkspaceSkill(workspaceDir, skillName);
}

export async function resolveSkill(
  skillName: string,
  workspaceDir?: string,
  agentId?: string,
): Promise<ResolvedSkill | null> {
  return resolveSkillWithContext(skillName, { workspaceDir, agentId });
}

/**
 * Resolve the project attached to this execution context. Project state is
 * deliberately read live rather than captured when a tool is registered, so
 * moving an existing chat takes effect on its next tool call or prompt build.
 */
export function resolveActiveProjectId(context: SkillResolutionContext): string | undefined {
  if (context.sandbox || context.agentId === PASSTHROUGH_AGENT_ID) return undefined;
  if (context.projectId?.trim()) return context.projectId.trim();
  if (!context.sessionKey?.trim()) return undefined;
  try {
    return getSessionProjectId(context.sessionKey.trim());
  } catch {
    return undefined;
  }
}

/** Searchable project skills for the active context. Routed skill-data stays hidden. */
export async function listSearchableProjectSkills(
  context: SkillResolutionContext,
): Promise<ProjectSkillMetadata[]> {
  const projectId = resolveActiveProjectId(context);
  if (!projectId) return [];
  try {
    return (await listProjectSkills(projectId)).filter((skill) => skill.library === "skills");
  } catch {
    return [];
  }
}

/** Resolve one skill using the complete project-aware precedence chain. */
export async function resolveSkillWithContext(
  skillName: string,
  context: SkillResolutionContext,
  options: SkillResolutionOptions = {},
): Promise<ResolvedSkill | null> {
  const { workspaceDir, agentId } = context;
  const projectId = resolveActiveProjectId(context);
  if (projectId) {
    try {
      const projectSkill = await resolveProjectSkill(projectId, skillName);
      if (projectSkill) {
        const content = (await readProjectSkillFile({
          projectId: projectSkill.projectId,
          library: projectSkill.library,
          name: projectSkill.name,
          filePath: "SKILL.md",
        })).toString("utf8");
        return {
          dir: projectSkill.directoryPath,
          skillFile: projectSkill.skillFilePath,
          content,
          source: `project/${projectSkill.library}`,
          projectId: projectSkill.projectId,
          projectLibrary: projectSkill.library,
          projectVisibility: projectSkill.visibility,
        };
      }
    } catch (error) {
      if (options.failClosedOnProjectError) throw error;
      // A stale/deleted project or temporarily unreadable project bundle must
      // not make all lower-precedence shared skills unavailable to the agent.
    }
  }

  if (workspaceDir) {
    const hit = await resolveWorkspaceSkillBody(workspaceDir, skillName);
    if (hit) {
      return {
        dir: hit.dir,
        skillFile: path.join(hit.dir, "SKILL.md"),
        content: hit.content,
        source: "workspace",
      };
    }
  }
  if (context.sandbox || agentId === PASSTHROUGH_AGENT_ID) return null;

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
  const hit = await resolveWorkspaceSkillBody(workspaceDir, skillName);
  if (!hit) return null;
  return {
    dir: hit.dir,
    skillFile: path.join(hit.dir, "SKILL.md"),
    content: hit.content,
    source: "workspace",
  };
}
