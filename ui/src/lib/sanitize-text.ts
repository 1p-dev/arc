/** Centralised text sanitisation for assistant output.
 *  Used by session previews, chat messages, and anywhere else
 *  raw assistant text is displayed to the user. */

const ARTIFACT_BLOCK_RE = /:::artifact\{[^}]*\}[\s\S]*?:::/g;
const ARTIFACT_OPEN_RE = /:::artifact\{[^}]*\}[\s\S]*/;
const FINAL_TAG_RE = /<\s*\/?final\s*>/gi;
const THINK_TAG_OPEN_RE = /<\s*think(?:ing)?\s*>/gi;
const THINK_TAG_CLOSE_RE = /<\s*\/\s*think(?:ing)?\s*>/gi;

/** Parsed result from extracting reasoning tags from raw assistant text. */
export type ParsedAssistantText = {
  text: string;
  reasoning: string[];
};

/**
 * Parse raw assistant text that may contain tag-based reasoning
 * (from providers like Google that use <think>/<final> tag hints).
 *
 * Extracts:
 *  - `{"type":"thinking","thinking":"..."}` JSON blocks → reasoning
 *  - `<think>...</think>` blocks → reasoning
 *  - `<final>...</final>` tags → stripped, content kept as visible text
 */
export function parseAssistantTaggedText(raw: string): ParsedAssistantText {
  const reasoning: string[] = [];
  let text = raw;

  // Extract JSON thinking blocks: {"type":"thinking","thinking":"..."}
  // These appear at the start of the text or on their own lines.
  text = text.replace(
    /\{["\s]*"?type"?\s*:\s*"thinking"[^}]*"thinking"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/g,
    (_match, content: string) => {
      const decoded = content
        .replace(/\\n/g, "\n")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
      if (decoded.trim()) reasoning.push(decoded.trim());
      return "";
    },
  );

  // Extract <think>...</think> blocks
  const thinkParts: string[] = [];
  let thinkDepth = 0;
  let thinkStart = -1;
  // Find all open/close tags and extract content
  const allTags = [
    ...Array.from(text.matchAll(THINK_TAG_OPEN_RE)).map((m) => ({ idx: m.index!, close: false, len: m[0].length })),
    ...Array.from(text.matchAll(THINK_TAG_CLOSE_RE)).map((m) => ({ idx: m.index!, close: true, len: m[0].length })),
  ].sort((a, b) => a.idx - b.idx);

  for (const tag of allTags) {
    if (!tag.close) {
      if (thinkDepth === 0) thinkStart = tag.idx + tag.len;
      thinkDepth++;
    } else if (thinkDepth > 0) {
      thinkDepth--;
      if (thinkDepth === 0 && thinkStart >= 0) {
        thinkParts.push(text.slice(thinkStart, tag.idx).trim());
      }
    }
  }
  // Remove all think tags and their content
  if (thinkParts.length > 0) {
    text = text.replace(/<\s*think(?:ing)?\s*>[\s\S]*?<\s*\/\s*think(?:ing)?\s*>/gi, "");
    for (const part of thinkParts) {
      if (part) reasoning.push(part);
    }
  }

  // Strip <final> tags (keep the content inside)
  text = text.replace(FINAL_TAG_RE, "");

  return { text: text.trim(), reasoning };
}

/** Strip NO_REPLY, artifact blocks, and prompt-leak preambles from text.
 *  Returns empty string if nothing meaningful remains. */
export function sanitizeAssistantText(raw: string): string {
  let text = raw;

  // NO_REPLY
  if (text.trim() === "NO_REPLY") return "";
  text = text.replace(/\bNO_REPLY\b/g, "");

  // Complete artifact blocks
  text = text.replace(ARTIFACT_BLOCK_RE, "");

  // Incomplete (streaming) artifact block at the end
  text = text.replace(ARTIFACT_OPEN_RE, "");

  // Strip <final> tags (keep content)
  text = text.replace(FINAL_TAG_RE, "");

  // Strip <chat-attachments> manifest (rendered separately as image blocks)
  text = text.replace(/<chat-attachments>[\s\S]*?<\/chat-attachments>/g, "");

  // Prompt-leak preambles the model sometimes echoes
  const leakMarkers = [
    "artifact protocol:",
    "current active artifact:",
    "identifier:",
  ];
  for (const marker of leakMarkers) {
    if (text.trimStart().toLowerCase().startsWith(marker)) {
      const blockEnd = text.trimStart().indexOf("\n\n");
      text = blockEnd === -1 ? "" : text.trimStart().slice(blockEnd + 2);
    }
  }

  return text.trim();
}
