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

import type { ResolvedSkillVisibility } from "./skills-visibility.js";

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
 * see skills-visibility.ts).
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
): string {
  if (skills.length === 0) return "";

  const rows = skills.map((s) => {
    const desc = s.description || "—";
    return `| ${s.name} | ${desc} |`;
  });

  return [
    "## Available Skills",
    "",
    "| Skill | Description |",
    "|-------|-------------|",
    ...rows,
  ].join("\n");
}
