/**
 * Build prompt sections for tiered skill visibility.
 *
 * - Force-loaded content is rendered as plain prompt text: each skill's body
 *   (frontmatter stripped) concatenated with blank-line separators. There is
 *   no per-skill header, no "Force-loaded Skills" wrapper -- the LLM sees
 *   the content as ordinary system prompt material, not as "skills it was
 *   given". This matters most for sandbox kernels where framing these as
 *   "skills" would weaken their authority.
 * - Hinted skills are rendered as a compact name + description table under
 *   `## Available Skills`. These ARE meant to look like a catalogue -- the
 *   agent searches them at runtime.
 */

import * as nodePath from "node:path";
import { isWithin } from "../../canon/paths.js";
// Moved out of `plugin/src/skills-prompt-builder.ts` by plugin-migration chunk 22, body verbatim.
import { arePromptCataloguesHidden, getCacheSharedSkillNames } from "../prompt-config/config.js";
import type { ResolvedSkillVisibility } from "../skills/visibility.js";

/**
 * Strip YAML frontmatter from a SKILL.md file, returning only the body.
 */
function stripFrontmatter(content: string): string {
  // Normalise CRLF → LF (files scp'd from Windows may have \r\n)
  const norm = content.replace(/\r\n/g, "\n");
  const match = norm.match(/^---\n[\s\S]*?\n---\n*/);
  if (match) return norm.slice(match[0].length).trim();
  return norm.trim();
}

/**
 * Build the force-loaded content block. Returns plain prompt text -- no
 * "## Force-loaded Skills" wrapper, no per-skill `### <name>` dividers.
 * Each skill's body is rendered as-is, separated by blank lines, in the
 * order supplied by the caller (nano-* first, then everything else --
 * see agents/skills/visibility-resolve.ts).
 *
 * Rendering this way means the LLM reads force-loaded content as ordinary
 * system prompt material. That keeps sandbox kernels coherent (they don't
 * get framed as "skills the agent has") and lets role-specific force-loads
 * blend seamlessly with the rest of the prompt.
 */
export function buildForceLoadedSection(
  skills: ResolvedSkillVisibility["forceLoaded"],
): string {
  if (skills.length === 0) return "";

  return skills.map((s) => stripFrontmatter(s.content)).join("\n\n");
}

/**
 * Build the hinted skills section.
 * Returns empty string if no skills are hinted.
 */
export function buildHintedSection(
  skills: ResolvedSkillVisibility["hinted"],
  heading = "## Available Skills",
): string {
  // Temporary experiment: catalogue tables off, discovery via search only.
  if (arePromptCataloguesHidden()) return "";
  if (skills.length === 0) return "";

  const rows = skills.map((s) => {
    const desc = s.description || "—";
    return `| ${s.name} | ${desc} |`;
  });

  return [
    heading,
    "",
    "| Skill | Description |",
    "|-------|-------------|",
    ...rows,
  ].join("\n");
}

export type CacheOrderedSkillSections = {
  /** Skills guaranteed to be common to ordinary agent roles. */
  shared: string;
  /** Role, project, channel and session-specific skills. */
  roleSpecific: string;
  /** Skills owned by this agent's workspace. */
  agentSpecific: string;
};

/**
 * Through the canon API: the parent is `<workspaceDir>/skills` built from the
 * workspace handed to the prompt build, while a skill's own path comes from the
 * catalog's source roots (`<configHome>/skills`, `~/.agents/skills`, configured
 * extra dirs, plugin dirs). Two routes to one tree; raw, an agent-owned skill
 * was silently reclassified as shared and the cache-ordered prompt prefix moved
 * with it.
 */
function isPathInside(parent: string, candidate: string): boolean {
  return isWithin(parent, candidate);
}

/**
 * Split rendered skills at guaranteed cross-role and agent-workspace
 * boundaries. Universal defaults shared by every ordinary role lead the
 * system prompt. Role, project and runtime additions follow later. A forged
 * agent's workspace-owned skills are returned separately for the terminal
 * agent-specific context.
 *
 * Relative order within each group is preserved. A project, role or workspace
 * override of a normally shared skill is deliberately kept out of the shared
 * prefix because its body may differ from the universal copy.
 */
export function buildCacheOrderedSkillSections(
  skills: ResolvedSkillVisibility,
  workspaceDir: string,
): CacheOrderedSkillSections {
  const agentSkillsRoot = nodePath.join(workspaceDir, "skills");
  const cacheSharedNames = getCacheSharedSkillNames();
  const sharedForceLoaded: ResolvedSkillVisibility["forceLoaded"] = [];
  const roleForceLoaded: ResolvedSkillVisibility["forceLoaded"] = [];
  const agentForceLoaded: ResolvedSkillVisibility["forceLoaded"] = [];
  const sharedHinted: ResolvedSkillVisibility["hinted"] = [];
  const roleHinted: ResolvedSkillVisibility["hinted"] = [];
  const agentHinted: ResolvedSkillVisibility["hinted"] = [];

  for (const skill of skills.forceLoaded) {
    if (skill.promptScope === "agent" || isPathInside(agentSkillsRoot, skill.path)) {
      agentForceLoaded.push(skill);
    } else if (
      skill.promptScope !== "role" &&
      cacheSharedNames.forceLoaded.has(skill.name)
    ) {
      sharedForceLoaded.push(skill);
    } else {
      roleForceLoaded.push(skill);
    }
  }

  for (const skill of skills.hinted) {
    if (skill.promptScope === "agent" || isPathInside(agentSkillsRoot, skill.path)) {
      agentHinted.push(skill);
    } else if (
      skill.promptScope !== "role" &&
      cacheSharedNames.hinted.has(skill.name)
    ) {
      sharedHinted.push(skill);
    } else {
      roleHinted.push(skill);
    }
  }

  return {
    shared: [
      buildForceLoadedSection(sharedForceLoaded),
      buildHintedSection(sharedHinted),
    ]
      .filter(Boolean)
      .join("\n\n"),
    roleSpecific: [
      buildForceLoadedSection(roleForceLoaded),
      buildHintedSection(roleHinted, "## Additional Skills"),
    ]
      .filter(Boolean)
      .join("\n\n"),
    agentSpecific: [
      buildForceLoadedSection(agentForceLoaded),
      buildHintedSection(agentHinted, "## Agent Skills"),
    ]
      .filter(Boolean)
      .join("\n\n"),
  };
}
