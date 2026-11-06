/**
 * Replies written while the agent still emitted `:::artifact{...}` blocks
 * (retired by private-repo/1p/plans/panels/ ruling 28: the agent writes a file and opens it
 * as a tab instead). The canvas that drew them is gone, so an old block shows
 * inline where it stood: a Markdown document as text under its title, anything
 * else as a titled code block. A block still open mid-stream is left as it is.
 */

const ARTIFACT_BLOCK_RE = /:::artifact\{([^}]*)\}[ \t]*\r?\n([\s\S]*?)\r?\n:::[ \t]*(?=\r?\n|$)/g;
const ATTR_RE = /([a-zA-Z_][\w-]*)\s*=\s*"([^"]*)"/g;

function attributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of raw.matchAll(ATTR_RE)) attrs[match[1]] = match[2];
  return attrs;
}

/** The code fence's language for a block's type. */
function fenceLanguage(mimeType: string): string {
  const t = mimeType.toLowerCase();
  if (t.includes("html")) return "html";
  if (t.includes("json")) return "json";
  if (t.includes("csv")) return "csv";
  if (t.includes("typescript")) return "typescript";
  if (t.includes("javascript")) return "javascript";
  if (t.includes("python")) return "python";
  if (t.includes("css")) return "css";
  if (t.includes("svg") || t.includes("xml")) return "xml";
  return "";
}

/** A fence longer than any run of backticks inside, so the content cannot close it. */
function fenceFor(content: string): string {
  const longest = Math.max(0, ...[...content.matchAll(/`+/g)].map((m) => m[0].length));
  return "`".repeat(Math.max(3, longest + 1));
}

export function legacyArtifactsToMarkdown(text: string): string {
  if (!text.includes(":::artifact{")) return text;
  return text.replace(ARTIFACT_BLOCK_RE, (_block, rawAttrs: string, content: string) => {
    const attrs = attributes(rawAttrs);
    const title = (attrs.title || attrs.identifier || "Document").trim();
    const mimeType = attrs.type || "text/markdown";
    if (mimeType.toLowerCase().includes("markdown")) {
      return `**${title}**\n\n${content}`;
    }
    const fence = fenceFor(content);
    return `**${title}**\n\n${fence}${fenceLanguage(mimeType)}\n${content}\n${fence}`;
  });
}
