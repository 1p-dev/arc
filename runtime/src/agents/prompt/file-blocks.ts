/**
 * One shape for "here is a file" in a system prompt.
 *
 * Two assemblers put whole files into the prompt: the bootstrap block
 * (workspace files: AGENTS.md, ROLE.md, MEMORY.md, custom paths) and the
 * force-loaded skills block (the nano-* kit and the sandbox kernel). Before
 * 2026-09-15 they disagreed -- bootstrap named each file under `## <name>`
 * while force-loaded skills were concatenated with a blank line and nothing
 * else, so an agent reading its own base prompt could not tell where one nano
 * skill ended and the next began. Both now render through here.
 *
 * The header names the file. The separator is a Markdown thematic break, which
 * is why the blank line before it matters: `---` directly under a line of text
 * is a setext H2, and directly at the start of a block is frontmatter.
 */

/**
 * Strip YAML frontmatter from a SKILL.md file, returning only the body.
 */
export function stripFrontmatter(content: string): string {
  // Normalise CRLF → LF (files scp'd from Windows may have \r\n)
  const norm = content.replace(/\r\n/g, "\n");
  const match = norm.match(/^---\n[\s\S]*?\n---\n*/);
  if (match) {
    return norm.slice(match[0].length).trim();
  }
  return norm.trim();
}

/** Divides two consecutive file blocks. */
export const PROMPT_FILE_SEPARATOR = "---";

/** Renders one file as `## <label>` followed by its content. */
export function renderPromptFileBlock(label: string, content: string): string {
  return `## ${label}\n\n${content}`;
}

/**
 * Joins rendered file blocks with the separator. Empty blocks are dropped
 * first, so the rule count is always the number of files rendered minus one
 * and a disabled or empty file never leaves a dangling divider.
 */
export function joinPromptFileBlocks(blocks: readonly string[]): string {
  return blocks.filter((block) => block.trim().length > 0).join(`\n\n${PROMPT_FILE_SEPARATOR}\n\n`);
}

/** A section of the system prompt that is itself a run of file blocks. */
export type PromptFileRun = { readonly fileBlocks: string };

/** A system-prompt section: prose, or a run of file blocks. Empty ones are dropped. */
export type PromptSection = string | PromptFileRun | undefined | null;

/** Marks a rendered run of file blocks so the section join can see it. */
export function promptFileRun(fileBlocks: string): PromptFileRun {
  return { fileBlocks };
}

function sectionText(section: PromptSection): string {
  return typeof section === "object" && section !== null ? section.fileBlocks : (section ?? "");
}

function isFileRun(section: PromptSection): section is PromptFileRun {
  return typeof section === "object" && section !== null && section.fileBlocks.length > 0;
}

/**
 * Joins prompt sections with a blank line, except where two runs of file
 * blocks meet: there the join is the file separator, so the last file of one
 * run and the first file of the next are divided like the files inside each
 * run. The skills blocks, the instruction scopes, the bootstrap files and the
 * primary memory READ.md are all runs; the directives, tables and footers
 * between them are prose, and when every prose section between two runs is
 * empty on a given host the runs become neighbours.
 */
export function joinPromptSections(sections: readonly PromptSection[]): string {
  let out = "";
  let previousWasRun = false;
  for (const section of sections) {
    const text = sectionText(section);
    if (!text) {
      continue;
    }
    const run = isFileRun(section);
    if (out) {
      out += previousWasRun && run ? `\n\n${PROMPT_FILE_SEPARATOR}\n\n` : "\n\n";
    }
    out += text;
    previousWasRun = run;
  }
  return out;
}

/** True when the last non-empty section is a run of file blocks. */
export function endsWithPromptFileRun(sections: readonly PromptSection[]): boolean {
  const last = sections.findLast((section) => sectionText(section).length > 0);
  return isFileRun(last);
}

/** True when the first non-empty section is a run of file blocks. */
export function startsWithPromptFileRun(sections: readonly PromptSection[]): boolean {
  const first = sections.find((section) => sectionText(section).length > 0);
  return isFileRun(first);
}
