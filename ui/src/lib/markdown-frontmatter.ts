/**
 * Split a leading YAML frontmatter block off a markdown string. Frontmatter is
 * the `---` ... `---` fence at the very top of the file (optionally preceded by
 * a BOM). Returns the inner YAML text (without the fences) and the body that
 * follows. When there's no frontmatter -- or the block is empty -- `frontmatter`
 * is null and the original string is the body, so callers render as before.
 *
 * Shared by the file preview (which shows the block as a collapsible panel) and
 * the print view (which prints the body alone).
 */
export function splitFrontmatter(raw: string): { frontmatter: string | null; body: string } {
  // Drop a leading UTF-8 BOM so the opening fence is still anchored at start.
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(text);
  if (!match) return { frontmatter: null, body: raw };
  const inner = match[1];
  const body = match[2] ?? "";
  if (inner.trim() === "") return { frontmatter: null, body };
  return { frontmatter: inner, body };
}
