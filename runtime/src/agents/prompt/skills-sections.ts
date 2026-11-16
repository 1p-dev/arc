/**
 * Build prompt sections for tiered skill visibility.
 *
 * - Force-loaded content is rendered as plain prompt text, one block per file:
 *   a `## <skill>/SKILL.md` header, the skill's body (frontmatter stripped),
 *   and a `---` rule between consecutive files. Header and rule are the same
 *   shape the bootstrap block uses for workspace files, so an agent reads one
 *   boundary convention across the whole prompt.
 *
 *   This reverses the 2026-04-16 "no per-skill header" render. That render was
 *   meant to keep sandbox kernels reading as system prompt rather than as
 *   "skills the agent was given", and its own mitigation for the boundaries it
 *   destroyed was a rule that every nano skill must open with an `# <Section>`
 *   H1 -- a rule the skill bodies have to remember. Naming the file is not the
 *   same as framing it as a skill: the header says which file this is, the
 *   content still reads as prompt material, and the boundary no longer depends
 *   on every author getting their first line right (operator, 2026-09-15).
 * - Hinted skills are rendered as a compact name + description table under
 *   `## Available Skills`. These ARE meant to look like a catalogue -- the
 *   agent searches them at runtime. A row shows the description's first
 *   sentence, capped (`HINTED_SKILL_ROW_MAX_CHARS`): the description is the
 *   skill's one text, written whole for the search's judge (up to
 *   `SKILL_DESCRIPTION_MAX_CHARS`), and the table is paid for on every turn.
 */

import * as nodePath from "node:path";
import { isWithin } from "../../canon/paths.js";
import { firstSentenceWithin } from "../../shared/text/first-sentence.js";
// Moved out of `plugin/src/skills-prompt-builder.ts` by plugin-migration chunk 22, body verbatim.
import { arePromptCataloguesHidden, getCacheSharedSkillNames } from "../prompt-config/config.js";
import type { ResolvedSkillVisibility } from "../skills/visibility.js";
import { joinPromptFileBlocks, renderPromptFileBlock, stripFrontmatter } from "./file-blocks.js";

/**
 * Build the force-loaded content block. Each skill renders as its own file
 * block -- `## <skill>/SKILL.md`, a blank line, the frontmatter-stripped body
 * -- in the order supplied by the caller (nano-* first, then everything else,
 * see agents/skills/visibility-resolve.ts). Consecutive blocks are divided by
 * PROMPT_FILE_SEPARATOR, so the number of rules is always one less than the
 * number of files.
 *
 * There is still no "## Force-loaded Skills" wrapper: the block is a sequence
 * of named files, not a catalogue of skills the agent may pick from.
 */
export function buildForceLoadedSection(skills: ResolvedSkillVisibility["forceLoaded"]): string {
  if (skills.length === 0) {
    return "";
  }

  return joinPromptFileBlocks(skills.map(renderForceLoadedSkill));
}

type ForceLoadedSkill = Pick<ResolvedSkillVisibility["forceLoaded"][number], "name" | "content" | "path">;

/** One force-loaded skill exactly as the prompt gives it; `pins` weighs a pinned skill by it. */
export function renderForceLoadedSkill(skill: ForceLoadedSkill): string {
  return renderPromptFileBlock(skillFileLabel(skill), stripFrontmatter(skill.content));
}

/**
 * The name a force-loaded skill goes under in the prompt. The label is the
 * skill's own name plus the file it lives in, never the absolute path: the
 * force-loaded block is a prompt-prefix cache key, and a host path would both
 * leak the layout and differ between a k8s tenant and bare metal for byte
 * identical content.
 */
function skillFileLabel(skill: ForceLoadedSkill): string {
  const file = skill.path ? nodePath.basename(skill.path) : "SKILL.md";
  return `${skill.name}/${file}`;
}

/** The longest a hinted skill's row text may be: its description's first sentence, capped. */
export const HINTED_SKILL_ROW_MAX_CHARS = 200;

/**
 * Build the hinted skills section.
 * Returns empty string if no skills are hinted.
 */
export function buildHintedSection(skills: ResolvedSkillVisibility["hinted"], heading = "## Available Skills"): string {
  // Temporary experiment: catalogue tables off, discovery via search only.
  if (arePromptCataloguesHidden()) {
    return "";
  }
  if (skills.length === 0) {
    return "";
  }

  const rows = skills.map((s) => {
    const desc = firstSentenceWithin(s.description ?? "", HINTED_SKILL_ROW_MAX_CHARS) || "—";
    return `| ${s.name} | ${desc} |`;
  });

  return [heading, "", "| Skill | Description |", "|-------|-------------|", ...rows].join("\n");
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
    } else if (skill.promptScope !== "role" && cacheSharedNames.forceLoaded.has(skill.name)) {
      sharedForceLoaded.push(skill);
    } else {
      roleForceLoaded.push(skill);
    }
  }

  for (const skill of skills.hinted) {
    if (skill.promptScope === "agent" || isPathInside(agentSkillsRoot, skill.path)) {
      agentHinted.push(skill);
    } else if (skill.promptScope !== "role" && cacheSharedNames.hinted.has(skill.name)) {
      sharedHinted.push(skill);
    } else {
      roleHinted.push(skill);
    }
  }

  return {
    shared: [buildForceLoadedSection(sharedForceLoaded), buildHintedSection(sharedHinted)].filter(Boolean).join("\n\n"),
    roleSpecific: [buildForceLoadedSection(roleForceLoaded), buildHintedSection(roleHinted, "## Additional Skills")]
      .filter(Boolean)
      .join("\n\n"),
    agentSpecific: [buildForceLoadedSection(agentForceLoaded), buildHintedSection(agentHinted, "## Agent Skills")]
      .filter(Boolean)
      .join("\n\n"),
  };
}
