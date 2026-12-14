/** Centralised text sanitisation for assistant output.
 *  Used by session previews, chat messages, and anywhere else
 *  raw assistant text is displayed to the user. */

const ARTIFACT_OPEN_MARKER = ":::artifact{";
const CHAT_ATTACHMENTS_OPEN = "<chat-attachments>";
const CHAT_ATTACHMENTS_CLOSE = "</chat-attachments>";
const FINAL_TAG_RE = /<\s*\/?final\s*>/gi;
const THINK_TAG_OPEN_RE = /<\s*think(?:ing)?\s*>/gi;
const THINK_TAG_CLOSE_RE = /<\s*\/\s*think(?:ing)?\s*>/gi;
const TRAILING_PARTIAL_THINK_RE = /^<\s*\/?t(?:h(?:i(?:n(?:k(?:i(?:n(?:g)?)?)?)?)?)?)?$/i;
const THINKING_JSON_PREFIX_RE = /\{["\s]*"?type"?\s*:\s*"thinking"/y;
const THINKING_JSON_KEY_RE = /"thinking"\s*:\s*"/y;

const SILENT_REPLY_TOKEN = "NO_REPLY";
const SILENT_PREFIX_RE = /^[A-Z_]+$/;

/**
 * True when `raw` (trimmed) is a prefix of NO_REPLY that hasn't fully streamed
 * yet -- e.g. "NO", "NO_", "NO_R", "NO_RE", "NO_REPL". Mirrors Player One's
 * `isSilentReplyPrefixText` so partial fragments never paint mid-stream and
 * leak as "NO!". Guards against false positives on natural-language replies
 * by requiring uppercase A-Z/underscore only AND either containing `_` or
 * being exactly "NO".
 */
export function isSilentReplyStreamingPrefix(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed !== trimmed.toUpperCase()) return false;
  if (trimmed.length < 2) return false;
  if (!SILENT_PREFIX_RE.test(trimmed)) return false;
  if (!SILENT_REPLY_TOKEN.startsWith(trimmed)) return false;
  return trimmed.includes("_") || trimmed === "NO";
}

/** Parsed result from extracting reasoning tags from raw assistant text. */
export type ParsedAssistantText = {
  text: string;
  reasoning: string[];
};

/**
 * Extract `{"type":"thinking","thinking":"..."}` JSON blocks in a single
 * forward pass (linear time even on repeated unclosed `{"type":"thinking"`).
 */
function extractJsonThinkingBlocks(raw: string, reasoning: string[]): string {
  if (!raw.includes('"thinking"')) return raw;

  let out = "";
  let outPos = 0;
  let cursor = raw.indexOf("{");

  while (cursor !== -1) {
    THINKING_JSON_PREFIX_RE.lastIndex = cursor;
    const prefixMatch = THINKING_JSON_PREFIX_RE.exec(raw);
    if (!prefixMatch) {
      cursor = raw.indexOf("{", cursor + 1);
      continue;
    }

    let scan = prefixMatch.index + prefixMatch[0].length;
    let matchedEnd = -1;
    let contentStart = -1;
    let contentEnd = -1;
    let nextOpenBrace = -1;
    let hitEnd = false;

    while (scan < raw.length) {
      const ch = raw[scan];
      if (ch === "{") {
        // Another `{` before `"thinking"` or `}`: advance directly to it so
        // every character is visited at most once.
        nextOpenBrace = scan;
        break;
      }
      if (ch === "}") {
        scan += 1;
        break;
      }
      if (ch === '"') {
        THINKING_JSON_KEY_RE.lastIndex = scan;
        const keyMatch = THINKING_JSON_KEY_RE.exec(raw);
        if (keyMatch) {
          contentStart = keyMatch.index + keyMatch[0].length;
          let strPos = contentStart;
          while (strPos < raw.length) {
            const c = raw[strPos];
            if (c === "\\") {
              strPos += 2;
              continue;
            }
            if (c === '"') {
              contentEnd = strPos;
              strPos += 1;
              break;
            }
            strPos += 1;
          }
          if (contentEnd === -1) {
            hitEnd = true;
            break;
          }
          while (strPos < raw.length && /\s/.test(raw[strPos])) {
            strPos += 1;
          }
          if (strPos < raw.length && raw[strPos] === "}") {
            matchedEnd = strPos + 1;
          } else {
            scan = strPos;
          }
          break;
        }
      }
      scan += 1;
    }

    if (matchedEnd !== -1 && contentStart !== -1 && contentEnd !== -1) {
      const decoded = raw
        .slice(contentStart, contentEnd)
        .replace(/\\n/g, "\n")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
      if (decoded.trim()) reasoning.push(decoded.trim());
      out += raw.slice(outPos, cursor);
      outPos = matchedEnd;
      cursor = raw.indexOf("{", matchedEnd);
      continue;
    }

    if (hitEnd || scan >= raw.length) {
      break;
    }

    cursor = nextOpenBrace !== -1 ? nextOpenBrace : raw.indexOf("{", scan);
  }

  return outPos === 0 ? raw : out + raw.slice(outPos);
}

/**
 * Strip complete `:::artifact{...}...:::` blocks and any trailing incomplete
 * `:::artifact{...}...` streaming block in linear time.
 */
function stripArtifactBlocks(text: string): string {
  let openIdx = text.indexOf(ARTIFACT_OPEN_MARKER);
  if (openIdx === -1) return text;

  let out = "";
  let pos = 0;
  while (openIdx !== -1) {
    const braceClose = text.indexOf("}", openIdx + ARTIFACT_OPEN_MARKER.length);
    if (braceClose === -1) {
      // No closing `}` anywhere in the remainder: nothing left can form an artifact block.
      return out + text.slice(pos);
    }
    out += text.slice(pos, openIdx);
    const blockClose = text.indexOf(":::", braceClose + 1);
    if (blockClose === -1) {
      // Unclosed streaming artifact block: drop everything from openIdx to end.
      return out;
    }
    pos = blockClose + 3;
    openIdx = text.indexOf(ARTIFACT_OPEN_MARKER, pos);
  }
  return out + text.slice(pos);
}

/**
 * Strip `<chat-attachments>...</chat-attachments>` blocks in linear time.
 */
function stripChatAttachmentsBlocks(text: string): string {
  let openIdx = text.indexOf(CHAT_ATTACHMENTS_OPEN);
  if (openIdx === -1) return text;

  let out = "";
  let pos = 0;
  while (openIdx !== -1) {
    const closeIdx = text.indexOf(CHAT_ATTACHMENTS_CLOSE, openIdx + CHAT_ATTACHMENTS_OPEN.length);
    if (closeIdx === -1) {
      return out + text.slice(pos);
    }
    out += text.slice(pos, openIdx);
    pos = closeIdx + CHAT_ATTACHMENTS_CLOSE.length;
    openIdx = text.indexOf(CHAT_ATTACHMENTS_OPEN, pos);
  }
  return out + text.slice(pos);
}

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
  let text = extractJsonThinkingBlocks(raw, reasoning);

  // Extract and remove <think>...</think> blocks in a single linear pass over matched tags.
  const thinkParts: string[] = [];
  const removeSpans: Array<[number, number]> = [];
  let thinkDepth = 0;
  let outerStart = -1;
  let thinkStart = -1;

  const allTags = [
    ...Array.from(text.matchAll(THINK_TAG_OPEN_RE)).map((m) => ({ idx: m.index!, close: false, len: m[0].length })),
    ...Array.from(text.matchAll(THINK_TAG_CLOSE_RE)).map((m) => ({ idx: m.index!, close: true, len: m[0].length })),
  ].sort((a, b) => a.idx - b.idx);

  for (const tag of allTags) {
    if (!tag.close) {
      if (thinkDepth === 0) {
        outerStart = tag.idx;
        thinkStart = tag.idx + tag.len;
      }
      thinkDepth++;
    } else if (thinkDepth > 0) {
      thinkDepth--;
      if (thinkDepth === 0 && outerStart >= 0 && thinkStart >= 0) {
        thinkParts.push(text.slice(thinkStart, tag.idx).trim());
        removeSpans.push([outerStart, tag.idx + tag.len]);
        outerStart = -1;
        thinkStart = -1;
      }
    }
  }
  // Handle unclosed <think> tag (mid-stream): treat everything from the
  // opening tag to end-of-string as reasoning-in-progress.
  if (thinkDepth > 0 && outerStart >= 0 && thinkStart >= 0) {
    const unclosed = text.slice(thinkStart).trim();
    if (unclosed) thinkParts.push(unclosed);
    removeSpans.push([outerStart, text.length]);
  }

  if (removeSpans.length > 0) {
    let rebuilt = "";
    let cursor = 0;
    for (const [start, end] of removeSpans) {
      rebuilt += text.slice(cursor, start);
      cursor = end;
    }
    rebuilt += text.slice(cursor);
    text = rebuilt;
    for (const part of thinkParts) {
      if (part) reasoning.push(part);
    }
  }

  // Strip a partial opening tag at the very end (mid-stream: "<thi", "<think", etc.)
  // Checked from the last `<` only, so scanning stays linear on repeated `<` runs.
  const lastLt = text.lastIndexOf("<");
  if (lastLt !== -1 && TRAILING_PARTIAL_THINK_RE.test(text.slice(lastLt))) {
    text = text.slice(0, lastLt);
  }

  // Strip <final> tags (keep the content inside)
  text = text.replace(FINAL_TAG_RE, "");

  return { text: text.trim(), reasoning };
}

/** Strip NO_REPLY, artifact blocks, and prompt-leak preambles from text.
 *  Returns empty string if nothing meaningful remains. */
export function sanitizeAssistantText(raw: string): string {
  let text = raw;

  // NO_REPLY (and streaming prefixes like "NO_", "NO_R", ...)
  if (isSilentReplyStreamingPrefix(text)) return "";
  text = text.replace(/\bNO_REPLY\b/g, "");

  // Complete and incomplete (streaming) artifact blocks
  text = stripArtifactBlocks(text);

  // Strip <final> tags (keep content)
  text = text.replace(FINAL_TAG_RE, "");

  // Strip <chat-attachments> manifest (rendered separately as image blocks)
  text = stripChatAttachmentsBlocks(text);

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
