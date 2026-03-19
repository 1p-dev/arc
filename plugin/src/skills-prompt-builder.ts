/**
 * Build prompt sections for tiered skill visibility.
 *
 * Generates two markdown sections:
 * 1. Force-loaded: full SKILL.md content under ## Force-loaded Skills
 * 2. Hinted: compact name + description table under ## Available Skills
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
 * Build the force-loaded skills section.
 * Returns empty string if no skills are force-loaded.
 */
export function buildForceLoadedSection(
  skills: ResolvedSkillVisibility["forceLoaded"],
): string {
  if (skills.length === 0) return "";

  const entries = skills.map((s) => {
    const body = stripFrontmatter(s.content);
    return `### ${s.name}\n\n${body}`;
  });

  return [
    "## Force-loaded Skills",
    "",
    "These skills are loaded for your role. If a skill applies to the current task, follow its instructions.",
    "",
    ...entries,
  ].join("\n");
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
    return `| ${s.name} | ${desc} | \`${s.path}\` |`;
  });

  return [
    "## Available Skills",
    "",
    "You have access to these additional skills. To use one, read its SKILL.md file at the given path first.",
    "",
    "| Skill | Description | Path |",
    "|-------|-------------|------|",
    ...rows,
    "",
    "For skills not listed here, use the `skills_search` tool to discover more.",
  ].join("\n");
}
