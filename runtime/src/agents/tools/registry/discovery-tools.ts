/**
 * The discovery tools, in a module of their own so a build script can read
 * the list without importing the search (`scripts/build-skills-index.mjs`
 * refuses a skill that guides one: they are never loaded, so no guide of
 * theirs would ever be sent).
 */

/**
 * The tools that find and load other tools and skills. The search itself is
 * how the agent reaches what they reach, so they are never a candidate, from
 * the catalogue or from a keyword strand: on mai (2026-11-07, again 2026-11-08
 * through a strand) the judge attached `tools_search` for a meme brief, and the
 * agent then searched tools by hand.
 */
const DISCOVERY_TOOLS: ReadonlySet<string> = new Set([
  "context_search",
  "tools_search",
  "tools_load",
  "skills_search",
  "skills_load",
  "sandbox_skills_load",
]);

export function isDiscoveryTool(name: string): boolean {
  return DISCOVERY_TOOLS.has(name);
}
