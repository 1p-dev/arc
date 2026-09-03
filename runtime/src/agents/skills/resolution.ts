/**
 * Skill resolution -- finds the on-disk directory for a named skill.
 *
 * Resolution order matches skills_load (the paths are illustrative, written in
 * bare-metal form; every one of them is resolved through the canon):
 *   1. Active-project skill (skills or routed skill-data)
 *   2. Workspace-local SKILL.md (depth 1-2 under the agent workspace)
 *   3. <config-home>/skills-<role>/<name>/SKILL.md   (role-scoped)
 *   4. Instance custom skill
 *   5. <config-home>/skills/<name>/SKILL.md          (global synced)
 *   6. <config-home>/skill-data/<name>/SKILL.md      (child skills)
 *
 * Returns the directory plus the parsed SKILL.md content so callers don't
 * have to reread it. Used by skills_load (display) and save_memory (as a
 * skill-name typo guard). Skill NOTES.md are NOT resolved here: a
 * project-owned body uses the NOTES.md in its own bundle exclusively, while
 * lower-scope bodies use agent-workspace and shared notes keyed by name. The
 * loader applies that policy through the notes module.
 *
 * Every directory here comes from the canon resolver, so the two config-home
 * spellings and the k8s / bare-metal layouts are decided in one place. The
 * catalog already carries every source; converging this directory walk onto a
 * pure catalog lookup is phase 4 of the skills re-architecture and a deliberate
 * behaviour change, not part of the move that brought this file here.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { easyConfigHomePath, resolveEasyCustomSkillsDir } from "../../canon/paths.js";
import {
  listProjectSkills,
  readProjectSkillFile,
  resolveProjectSkill,
  type ProjectSkillMetadata,
} from "../../projects/skills-store.js";
import { PASSTHROUGH_AGENT_ID, getSessionProjectId } from "../../projects/store.js";
import { resolveAgentSkillRole } from "./agent-skill-role.js";
import { catalogResolve, catalogWorkspaceSkillFileByDir } from "./catalog/wiring.js";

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

/**
 * Workspace bodies and shipped-skill metadata resolve through the runtime
 * skill catalog. Runtime, plugin and UI always deploy together at the same
 * commit, so the catalog is unconditionally present -- no fallback path.
 */

/**
 * Hinted-metadata lookup for a skill name the search index does not carry
 * (deliberately, for skill-data children). The catalog holds every source, so
 * a policy list naming a child resolves its description instead of rendering
 * blank. Null means genuine absence.
 */
export async function catalogSkillMeta(
  skillName: string,
): Promise<{ description: string; emoji?: string; path: string } | null> {
  const entry = await catalogResolve(skillName, {});
  return entry ? { description: entry.description, emoji: entry.emoji, path: entry.skillFile } : null;
}

/**
 * Workspace body resolution: pure catalog lookup, skills/ scope only. A null
 * from the catalog is a real miss; there is no rescue scan.
 */
async function resolveWorkspaceSkillBody(
  workspaceDir: string,
  skillName: string,
): Promise<{ dir: string; content: string } | null> {
  const skillFile = await catalogWorkspaceSkillFileByDir(workspaceDir, skillName);
  if (skillFile === null) return null;
  const content = await readIfExists(skillFile);
  return content ? { dir: path.dirname(skillFile), content } : null;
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
export async function listSearchableProjectSkills(context: SkillResolutionContext): Promise<ProjectSkillMetadata[]> {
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
        const content = (
          await readProjectSkillFile({
            projectId: projectSkill.projectId,
            library: projectSkill.library,
            name: projectSkill.name,
            filePath: "SKILL.md",
          })
        ).toString("utf8");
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

  const agentRole = agentId ? (resolveAgentSkillRole(agentId) ?? undefined) : undefined;

  if (agentRole) {
    const roleDir = easyConfigHomePath(`skills-${agentRole}`, skillName);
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
  const customDir = path.join(resolveEasyCustomSkillsDir(), skillName);
  const customContent = await readIfExists(path.join(customDir, "SKILL.md"));
  if (customContent) {
    return {
      dir: customDir,
      skillFile: path.join(customDir, "SKILL.md"),
      content: customContent,
      source: "custom",
    };
  }

  const globalDir = easyConfigHomePath("skills", skillName);
  const globalContent = await readIfExists(path.join(globalDir, "SKILL.md"));
  if (globalContent) {
    return {
      dir: globalDir,
      skillFile: path.join(globalDir, "SKILL.md"),
      content: globalContent,
      source: "global",
    };
  }

  const childDir = easyConfigHomePath("skill-data", skillName);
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
export async function resolveWorkspaceSkill(skillName: string, workspaceDir?: string): Promise<ResolvedSkill | null> {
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
