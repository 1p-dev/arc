/**
 * Skill resolution -- finds the on-disk directory for a named skill.
 *
 * Resolution order matches skills_load (the paths are illustrative, written in
 * bare-metal form; every one of them is resolved through the canon):
 *   1. Project skill (skills or routed skill-data), each layer of the
 *      project skill scope nearest first (`project-skill-scope.ts`)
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
 *
 * The workspace leg is a catalog lookup, and the catalog is `<workspace>/skills/`
 * only, refreshed at boot and on the five-minute sweep. `skills_search` sees
 * more than that: it walks the live workspace two levels deep. A skill the
 * search reports and this resolver misses is the defect in GitHub #711, so
 * `skills_load` passes `workspaceRescue` and the leg then refreshes the
 * workspace's catalog source (a skill newer than the sweep) and finally asks
 * the search's own walk (a SKILL.md outside `skills/`). Nothing on the turn
 * path passes it: the prompt build resolves every force-loaded name each turn,
 * and a scan per miss there is the 858 ms defect the catalog was built to
 * remove (private-repo/1p/plans/skills-resolution-rearchitecture/PLAN.md).
 */

import syncFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  playerOneConfigHomePath,
  resolvePlayerOneCustomSkillsDir,
  resolvePlayerOneManagedSkillsDir,
} from "../../canon/paths.js";
import { openBoundaryFile } from "../../infra/boundary-file-read.js";
import { operatorSkillLegs } from "../../plugins/operator-extensions/skills.js";
import { getOperatorExtensions } from "../../plugins/operator-extensions/state.js";
import { readProjectSkillFile, resolveProjectSkill, type ProjectSkillMetadata } from "../../projects/skills-store.js";
import { PASSTHROUGH_AGENT_ID } from "../../projects/store.js";
import { resolveAgentSkillRole, type AgentSkillRole } from "./agent-skill-role.js";
import { catalogRefreshWorkspaceSource, catalogResolve, catalogWorkspaceSkillFileByDir } from "./catalog/wiring.js";
import { projectSkillScope } from "./project-skill-scope.js";
import type { SkillResolutionContext } from "./resolution-context.js";
import { isSkillName } from "./skill-name.js";

// Every leg below joins a name onto a skills folder; the rule for what a name may be lives in skill-name.ts.
export { isSkillName };

// The context type and the active project moved below this module so the
// project skill scope can read them without importing the chain that reads
// the scope. Re-exported for the modules that import them from here.
export { resolveActiveProjectId, type SkillResolutionContext } from "./resolution-context.js";

/** The role tree a lookup reads: the one handed in, else the registered agent's. */
function lookupRole(context: SkillResolutionContext): AgentSkillRole | undefined {
  if (context.role) {
    return context.role;
  }
  return context.agentId ? (resolveAgentSkillRole(context.agentId) ?? undefined) : undefined;
}

/**
 * The search's workspace walk: every SKILL.md up to two levels under the
 * workspace, by name. Injected rather than imported because `sync.ts` (which
 * owns the walk) imports this module.
 */
export type WorkspaceSkillWalk = (workspaceDir: string) => Promise<ReadonlyArray<{ name: string; path: string }>>;

export interface SkillResolutionOptions {
  /** Write paths use this so a project resolution fault cannot fall through to shared storage. */
  failClosedOnProjectError?: boolean;
  /**
   * On a catalog miss at the workspace leg, refresh that workspace's catalog
   * source and then consult this walk before giving up. Only for explicit
   * loads (`skills_load`); see the file header for why the turn path must not
   * pass it.
   */
  workspaceRescue?: WorkspaceSkillWalk;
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

async function readContainedSkillFile(skillFile: string, rootDir: string): Promise<string | null> {
  const opened = await openBoundaryFile({
    absolutePath: skillFile,
    rootPath: rootDir,
    boundaryLabel: "skill root",
    rejectHardlinks: false,
  });
  if (!opened.ok) {
    return null;
  }
  try {
    return syncFs.readFileSync(opened.fd, "utf-8");
  } finally {
    syncFs.closeSync(opened.fd);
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

async function readSkillBody(skillFile: string | null, root: string): Promise<{ dir: string; content: string } | null> {
  if (skillFile === null) {
    return null;
  }
  const content = await readContainedSkillFile(skillFile, root);
  return content ? { dir: path.dirname(skillFile), content } : null;
}

/**
 * Workspace body resolution: a catalog lookup, skills/ scope only. Without a
 * rescue, a null from the catalog is a real miss.
 *
 * With one, the miss is checked against the two ways the catalog lags the
 * search: the workspace source is refreshed in place (one listing of
 * `<workspace>/skills/`, so a skill written since the last sweep is catalogued
 * for every later consumer, including the per-turn force-load of a skill this
 * load pins), and then the search's walk is asked for a body outside
 * `skills/`, which the catalog will not carry by contract.
 */
async function resolveWorkspaceSkillBody(
  workspaceDir: string,
  skillName: string,
  rescue?: WorkspaceSkillWalk,
  sandboxed = false,
): Promise<{ dir: string; content: string } | null> {
  const catalogRoot = sandboxed ? workspaceDir : path.join(workspaceDir, "skills");
  const catalogued = await readSkillBody(await catalogWorkspaceSkillFileByDir(workspaceDir, skillName), catalogRoot);
  if (catalogued || !rescue) {
    return catalogued;
  }

  if (await catalogRefreshWorkspaceSource(workspaceDir)) {
    const refreshed = await readSkillBody(await catalogWorkspaceSkillFileByDir(workspaceDir, skillName), catalogRoot);
    if (refreshed) {
      return refreshed;
    }
  }

  const walked = (await rescue(workspaceDir)).find((skill) => skill.name === skillName);
  return readSkillBody(walked?.path ?? null, workspaceDir);
}

/**
 * The shared rungs below the workspace, in precedence order, as directories.
 * One table feeds both the resolver and the miss report, so the paths a load
 * failure names are exactly the ones that were read.
 */
function sharedSkillLegs(skillName: string, agentRole: string | undefined): Array<{ dir: string; source: string }> {
  return [
    ...(agentRole
      ? [{ dir: playerOneConfigHomePath(`skills-${agentRole}`, skillName), source: `global/${agentRole}` }]
      : []),
    { dir: path.join(resolvePlayerOneCustomSkillsDir(), skillName), source: "custom" },
    { dir: path.join(resolvePlayerOneManagedSkillsDir(), skillName), source: "global" },
    { dir: playerOneConfigHomePath("skill-data", skillName), source: "child" },
  ];
}

/** True when the workspace leg is the last one this context may reach. */
function jailed(context: SkillResolutionContext): boolean {
  return context.sandbox === true || context.agentId === PASSTHROUGH_AGENT_ID;
}

/**
 * Where a load for this name would look, in order, as text for a miss report.
 * A miss that names its paths lets the agent (or the operator reading the
 * transcript) see whether the skill is in the wrong place or under the wrong
 * name, instead of being offered the same name back (#711).
 */
export function describeSkillLookup(skillName: string, context: SkillResolutionContext): string[] {
  const lines: string[] = [];
  if (!jailed(context)) {
    for (const leg of operatorSkillLegs(getOperatorExtensions().packages, skillName)) {
      lines.push(`${path.join(leg.dir, "SKILL.md")} (${leg.source})`);
    }
  }
  for (const projectId of projectSkillScope(context).ids) {
    lines.push(`project ${projectId}: skills/${skillName}/SKILL.md and skill-data/${skillName}/SKILL.md`);
  }
  if (context.workspaceDir) {
    lines.push(
      `${path.join(context.workspaceDir, "skills", skillName, "SKILL.md")} (or a SKILL.md named ${skillName} up to two levels under ${context.workspaceDir})`,
    );
  }
  if (jailed(context)) {
    return lines;
  }
  for (const leg of sharedSkillLegs(skillName, lookupRole(context))) {
    lines.push(`${path.join(leg.dir, "SKILL.md")} (${leg.source})`);
  }
  return lines;
}

export async function resolveSkill(
  skillName: string,
  workspaceDir?: string,
  agentId?: string,
): Promise<ResolvedSkill | null> {
  return resolveSkillWithContext(skillName, { workspaceDir, agentId });
}

/** Resolve one skill using the complete project-aware precedence chain. */
export async function resolveSkillWithContext(
  skillName: string,
  context: SkillResolutionContext,
  options: SkillResolutionOptions = {},
): Promise<ResolvedSkill | null> {
  if (!isSkillName(skillName)) {
    return null;
  }
  const { workspaceDir } = context;
  // The install's operator extensions outrank every other source: a hosted
  // policy skill must not be shadowed by a project, workspace or custom copy.
  // Jailed agents never reach them, as they never reach the shared rungs.
  if (!jailed(context)) {
    for (const leg of operatorSkillLegs(getOperatorExtensions().packages, skillName)) {
      const skillFile = path.join(leg.dir, "SKILL.md");
      const content = await readIfExists(skillFile);
      if (content) {
        return { dir: leg.dir, skillFile, content, source: leg.source };
      }
    }
  }
  // The project leg: each layer of the scope, nearest first, both libraries.
  for (const { projectId } of projectSkillScope(context).layers) {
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
      if (options.failClosedOnProjectError) {
        throw error;
      }
      // A stale/deleted project or temporarily unreadable project bundle must
      // not make all lower-precedence shared skills unavailable to the agent.
    }
  }

  if (workspaceDir) {
    const hit = await resolveWorkspaceSkillBody(workspaceDir, skillName, options.workspaceRescue, jailed(context));
    if (hit) {
      return {
        dir: hit.dir,
        skillFile: path.join(hit.dir, "SKILL.md"),
        content: hit.content,
        source: "workspace",
      };
    }
  }
  if (jailed(context)) {
    return null;
  }

  // The shared rungs. Precedence: workspace-local > role > custom > global/bundled > child.
  for (const leg of sharedSkillLegs(skillName, lookupRole(context))) {
    const skillFile = path.join(leg.dir, "SKILL.md");
    const content = await readIfExists(skillFile);
    if (content) {
      return { dir: leg.dir, skillFile, content, source: leg.source };
    }
  }

  return null;
}

/**
 * Workspace-only skill resolution. For JAILED (sandboxed) agents, which may load
 * ONLY their own `<workspace>/skills/` skills -- never global / role / custom /
 * child. Returns null for anything outside the workspace (the caller renders it
 * as a miss). Same host-side read as the workspace branch of resolveSkill; no
 * fs-bridge needed (a jailed agent's pack skills are installed host-side under
 * ~/.1p/workspaces/<id>/skills/).
 */
export async function resolveWorkspaceSkill(
  skillName: string,
  workspaceDir?: string,
  options: Pick<SkillResolutionOptions, "workspaceRescue"> = {},
): Promise<ResolvedSkill | null> {
  if (!workspaceDir || !isSkillName(skillName)) {
    return null;
  }
  const hit = await resolveWorkspaceSkillBody(workspaceDir, skillName, options.workspaceRescue, true);
  if (!hit) {
    return null;
  }
  return {
    dir: hit.dir,
    skillFile: path.join(hit.dir, "SKILL.md"),
    content: hit.content,
    source: "workspace",
  };
}
