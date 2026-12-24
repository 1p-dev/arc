/**
 * Markdown marks read as plain words for single-line previews (Dashboard
 * "Running now", Inbox reply alerts). Linear time on any input, including long
 * streaming lines or repeated `[` and `*`.
 */

const CODE_FENCE_RE = /^\s*(?:`{3,}[^`]*|~{3,}[^~]*)$/;
const HORIZONTAL_RULE_RE = /^\s*[-*_=\u2500](?:\s*[-*_=\u2500]){2,}\s*$/;
const TABLE_DIVIDER_RE = /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+(?:\s*:?-{2,}:?\s*)?$/;
const LEAD_MARK_RE = /^\s*(?:#{1,6}(?:\s+|$)|>\s*|[-+*](?:\s+|$)|\d+[.)]\s+)/;
// Stopping at `[` as well as `]` keeps link scanning linear on long runs of `[`.
const LINK_RE = /!?\[([^\][\n]*)\]\([^)\n]*\)/g;
// Paired single-asterisk emphasis, keeping `[*]` and `2 * 3` untouched.
const ITALIC_RE = /(^|[\s(["'])\*([^\s*\])},.;:!?](?:[^*]*[^\s*[\]])?)\*(?=$|[\s.,;:!?)\]"'])/g;
// Unclosed opening single-asterisk emphasis from a streaming or cut line (e.g. `*Goog`).
const UNCLOSED_ITALIC_RE = /(^|[\s(["'])\*(?=[A-Za-z0-9])/g;

/**
 * Turn one line of markdown into plain words: links keep their label, inline
 * emphasis/code/strikethrough and leading block marks go, while literal tokens
 * like `[*]`, `2 * 3`, `snake_case`, `C#`, `~/projects/demo` and `#1878` stay intact.
 * Lines made only of marks (`---`, code fences, table dividers) return `""`.
 */
export function plainLine(line: string): string {
  if (!line) return "";
  if (CODE_FENCE_RE.test(line) || HORIZONTAL_RULE_RE.test(line) || TABLE_DIVIDER_RE.test(line)) {
    return "";
  }
  let out = line;
  // Strip nested leading block marks (e.g. `> - **Heading**`, `## Title`, `1. Step`).
  for (;;) {
    const next = out.replace(LEAD_MARK_RE, "");
    if (next === out) break;
    out = next;
  }
  // Re-check marks-only after stripping leading blockquote/list prefixes (e.g. `> ---`).
  if (CODE_FENCE_RE.test(out) || HORIZONTAL_RULE_RE.test(out) || TABLE_DIVIDER_RE.test(out)) {
    return "";
  }
  return out
    .replace(LINK_RE, "$1")
    .replace(/`+|~~|\*{2,}/g, "")
    .replace(ITALIC_RE, "$1$2")
    .replace(UNCLOSED_ITALIC_RE, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export const DEFAULT_PLAIN_LINE_MAX_CHARS = 480;

/**
 * The last line in `text` that still has readable words after stripping
 * markdown marks. Each line is sliced before cleaning so a long streaming
 * reply costs no more than a short one.
 */
export function lastPlainLine(
  text: string | null | undefined,
  maxLineChars = DEFAULT_PLAIN_LINE_MAX_CHARS,
): string | undefined {
  if (!text) return undefined;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cleaned = plainLine(lines[i].slice(0, maxLineChars));
    if (cleaned) return cleaned;
  }
  return undefined;
}
