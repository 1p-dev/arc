/**
 * What a SKILL.md tells the search about itself beyond its name and tags: the
 * description, the tools it drives, and what the file weighs.
 *
 * A skill has one text about itself, the front matter's `description:`. The
 * keyword matcher scores it, `skills_search` and the raw `context_search`
 * rows show it, a pointer row shows its first sentence, a hinted skill's row in
 * the base prompt shows its first sentence, and the hydrated `context_search`
 * judge reads it whole and never the body
 * (private-repo/1p/plans/hydrated-context-search/, "The judge"). There used
 * to be a second text for the judge, `metadata.player-one.summary`; two texts
 * drifted, so it went (2026-11-08), and the bundled-skills check refuses it if
 * it comes back (`bundledSkillFrontMatterErrors`, run by the index build).
 *
 * The description's length limit is the judge's: `SKILL_DESCRIPTION_MAX_CHARS`
 * (`skill-description-limit.ts`), which `CANDIDATE_TEXT_LIMITS.skillDescription`
 * takes, so nothing a skill says about itself is cut before the judge reads it.
 */

import { resolvePlayerOneManifestBlock } from "../../shared/frontmatter.js";
import { parseFrontmatter } from "./frontmatter.js";
import { SKILL_DESCRIPTION_MAX_CHARS } from "./skill-description-limit.js";

/**
 * The tools a skill drives, declared in its own front matter
 * (`metadata.player-one.tools: [ui_show]`), or none. When the hydrated search
 * inlines the skill it attaches these in the same call, so a tool a brief would
 * never name (the draft card behind an email, the cron tool behind a schedule)
 * arrives with the skill that uses it (mai, 2026-11-08: four of the most missed
 * items were such tools).
 */
export function resolveSkillTools(content: string): string[] {
  const block = resolvePlayerOneManifestBlock({ frontmatter: parseFrontmatter(content) });
  const raw = block?.tools;
  if (!Array.isArray(raw)) {
    return [];
  }
  return [...new Set(raw.filter((name): name is string => typeof name === "string").map((name) => name.trim()))].filter(
    Boolean,
  );
}

/** The SKILL.md in bytes: what loading the skill whole costs before its notes. */
export function skillFileBytes(content: string): number {
  return Buffer.byteLength(content, "utf8");
}

/** What a full-text index row needs from the body the caller would load: the
 *  index row holds the body, never the front matter's description. */
export type SkillSearchFacts = {
  description?: string;
  sizeBytes: number;
};

/** Both facts from text already in hand, so a row costs no read of its own. */
export function skillSearchFacts(content: string): SkillSearchFacts {
  const description = (parseFrontmatter(content).description ?? "").replace(/\s+/g, " ").trim();
  return { ...(description ? { description } : {}), sizeBytes: skillFileBytes(content) };
}

/**
 * What is wrong with a bundled skill's front matter, one line each, or nothing:
 * a description past the judge's limit, or a `summary` under our block, the
 * second text that was retired. The index build fails on any of them.
 */
export function bundledSkillFrontMatterErrors(content: string): string[] {
  const frontmatter = parseFrontmatter(content);
  const errors: string[] = [];
  const description = (frontmatter.description ?? "").replace(/\s+/g, " ").trim();
  if (description.length > SKILL_DESCRIPTION_MAX_CHARS) {
    errors.push(`description is ${description.length} characters, over the ${SKILL_DESCRIPTION_MAX_CHARS} limit`);
  }
  const block = resolvePlayerOneManifestBlock({ frontmatter });
  if (block && "summary" in block) {
    errors.push("metadata.player-one.summary is retired: the description is the one text, so move it there");
  }
  return errors;
}
