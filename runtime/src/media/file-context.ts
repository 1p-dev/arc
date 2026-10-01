const XML_ESCAPE_MAP: Record<string, string> = {
  "<": "&lt;",
  ">": "&gt;",
  "&": "&amp;",
  '"': "&quot;",
  "'": "&apos;",
};

function xmlEscapeAttr(value: string): string {
  return value.replace(/[<>&"']/g, (char) => XML_ESCAPE_MAP[char] ?? char);
}

function escapeFileBlockContent(value: string): string {
  return value.replace(/<\s*\/\s*file\s*>/gi, "&lt;/file&gt;").replace(/<\s*file\b/gi, "&lt;file");
}

function sanitizeFileName(value: string | null | undefined, fallbackName: string): string {
  const normalized = typeof value === "string" ? value.replace(/[\r\n\t]+/g, " ").trim() : "";
  return normalized || fallbackName;
}

export function renderFileContextBlock(params: {
  filename?: string | null;
  fallbackName?: string;
  mimeType?: string | null;
  content: string;
  surroundContentWithNewlines?: boolean;
}): string {
  const fallbackName =
    typeof params.fallbackName === "string" && params.fallbackName.trim().length > 0
      ? params.fallbackName.trim()
      : "attachment";
  const safeName = sanitizeFileName(params.filename, fallbackName);
  const safeContent = escapeFileBlockContent(params.content);
  const attrs = [
    `name="${xmlEscapeAttr(safeName)}"`,
    typeof params.mimeType === "string" && params.mimeType.trim()
      ? `mime="${xmlEscapeAttr(params.mimeType.trim())}"`
      : undefined,
  ]
    .filter(Boolean)
    .join(" ");

  if (params.surroundContentWithNewlines === false) {
    return `<file ${attrs}>${safeContent}</file>`;
  }
  return `<file ${attrs}>\n${safeContent}\n</file>`;
}

const XML_UNESCAPE_MAP: Record<string, string> = {
  "&lt;": "<",
  "&gt;": ">",
  "&amp;": "&",
  "&quot;": '"',
  "&apos;": "'",
};

/** One block as `renderFileContextBlock` wrote it, its attributes unescaped. */
export type FileContextBlockHeader = { name: string; mimeType?: string };

// The opening tag exactly as `renderFileContextBlock` writes it: a name, an
// optional MIME type, each XML-escaped so neither holds a quote or an angle
// bracket, then the content on its own lines.
const FILE_BLOCK_RE = /^<file name="([^"<>]*)"(?: mime="([^"<>]*)")?>\n([\s\S]*)\n<\/file>$/;

/**
 * Read back the file blocks a text ends with, as the media understanding pass
 * appended them (`renderFileContextBlock`, joined by blank lines after the
 * sender's words). Returns the text before them and each block's header, or
 * null unless the text ends with at least one block in exactly that form. A
 * block's content cannot hold `<file` or `</file>` (the writer escapes both),
 * so the last `<file ` in the text is where the last block begins.
 */
export function readTrailingFileContextBlocks(
  text: string,
): { before: string; blocks: FileContextBlockHeader[] } | null {
  let rest = text.trimEnd();
  const blocks: FileContextBlockHeader[] = [];
  while (rest.endsWith("</file>")) {
    const start = rest.lastIndexOf("<file ");
    if (start === -1) {
      return null;
    }
    const match = FILE_BLOCK_RE.exec(rest.slice(start));
    if (!match || /<\s*\/\s*file\s*>|<\s*file\b/i.test(match[3] ?? "")) {
      return null;
    }
    const before = rest.slice(0, start);
    if (before && !before.endsWith("\n\n")) {
      return null;
    }
    const unescape = (value: string) =>
      value.replace(/&(?:lt|gt|amp|quot|apos);/g, (entity) => XML_UNESCAPE_MAP[entity] ?? entity);
    blocks.unshift({ name: unescape(match[1] ?? ""), ...(match[2] ? { mimeType: unescape(match[2]) } : {}) });
    rest = before.trimEnd();
  }
  return blocks.length > 0 ? { before: rest, blocks } : null;
}
