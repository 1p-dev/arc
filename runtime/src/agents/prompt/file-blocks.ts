/**
 * One shape for "here is a file" in a system prompt.
 *
 * Two assemblers put whole files into the prompt: the bootstrap block
 * (workspace files: AGENTS.md, USER.md, MEMORY.md, custom paths) and the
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
