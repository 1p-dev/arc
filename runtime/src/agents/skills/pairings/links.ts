/**
 * The links between skills and tools: the one place they are declared and
 * read (private-repo/1p/tasks/hydrated-context-search-tool-bound-skills.md).
 *
 * Every link is written in a skill's front matter, under
 * `metadata.player-one`, in one of two kinds:
 *
 *   tools:  [panels, workspace_write_file]  the skill uses these tools: loading
 *                                            the skill attaches them.
 *   guides: [panels]                         the skill is the manual for these
 *                                            tools: loading a tool brings its
 *                                            guide. A guide uses what it guides,
 *                                            so `guides` implies `tools`.
 *
 * The skill file and not the tool definition, because skills are content that
 * operators and projects write too: a field in code could not cover their
 * skills, an MCP tool or a dynamic one, and one place means one validator.
 *
 * Pure: no I/O. The build checks shipped links (`scripts/build-skills-index.mjs`
 * through `linkErrors`); the skill catalogue indexes them when it re-indexes
 * (`catalog/service.ts`), so the turn path reads a map.
 */

import { resolvePlayerOneManifestBlock } from "../../../shared/frontmatter.js";
import { parseFrontmatter } from "../frontmatter.js";

export type SkillLinks = {
  /** Tools the skill uses, its guided tools included. */
  tools: readonly string[];
  /** Tools the skill is the manual for. */
  guides: readonly string[];
};

export const NO_LINKS: SkillLinks = Object.freeze({ tools: Object.freeze([]), guides: Object.freeze([]) });

/**
 * A guide is sent whole beside the tool that asked for it, so it must be
 * short: past this a shipped guide fails the build, and any other is named as
 * a pointer instead of sent.
 */
export const GUIDE_MAX_BYTES = 12_000;

/** What the guides one call sends may add up to; the rest are pointers. */
export const GUIDE_CALL_BUDGET_BYTES = 20_000;

function nameList(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const names = raw.filter((name): name is string => typeof name === "string").map((name) => name.trim());
  return [...new Set(names.filter(Boolean))];
}

/** The links in an already-parsed front matter map. */
export function readSkillLinksFromFrontmatter(frontmatter: Record<string, unknown>): SkillLinks {
  const block = resolvePlayerOneManifestBlock({ frontmatter });
  if (!block) {
    return NO_LINKS;
  }
  const guides = nameList(block.guides);
  const tools = [...new Set([...nameList(block.tools), ...guides])];
  return tools.length === 0 ? NO_LINKS : { tools, guides };
}

/** The links a SKILL.md declares. */
export function readSkillLinks(content: string): SkillLinks {
  return readSkillLinksFromFrontmatter(parseFrontmatter(content));
}

/**
 * Whether a front matter map may carry links, without parsing its metadata:
 * the re-index runs this over every skill and parses only the few that pass.
 */
export function mayDeclareLinks(frontmatter: Record<string, string>): boolean {
  const raw = frontmatter.metadata;
  return typeof raw === "string" && (raw.includes("tools") || raw.includes("guides"));
}

/**
 * What is wrong with a shipped skill's links, one line each. Checked at build,
 * where every shipped skill and tool is known: a name that is no tool, a guide
 * past the size limit, a guide for a discovery tool (always present, never
 * loaded, so nothing would ever send it). One guide per tool is checked across
 * skills by the caller.
 */
export function linkErrors(params: {
  links: SkillLinks;
  sizeBytes: number;
  isKnownTool: (name: string) => boolean;
  isDiscoveryTool: (name: string) => boolean;
}): string[] {
  const errors: string[] = [];
  const unknown = params.links.tools.filter((name) => !params.isKnownTool(name));
  if (unknown.length > 0) {
    errors.push(`declares tools that do not exist: ${unknown.join(", ")}`);
  }
  if (params.links.guides.length > 0 && params.sizeBytes > GUIDE_MAX_BYTES) {
    errors.push(
      `guides ${params.links.guides.join(", ")} but is ${params.sizeBytes} bytes; a guide may be at most ${GUIDE_MAX_BYTES}. Split a short guide out of it.`,
    );
  }
  const discovery = params.links.guides.filter((name) => params.isDiscoveryTool(name));
  if (discovery.length > 0) {
    errors.push(`guides a discovery tool, which is never loaded: ${discovery.join(", ")}`);
  }
  return errors;
}
