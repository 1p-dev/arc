import { Fragment, type ReactNode } from "react";

const MARK_OPEN = "<mark>";
const MARK_CLOSE = "</mark>";

/**
 * Render search-result text safely as React nodes without `dangerouslySetInnerHTML`.
 *
 * When `allowMarks` is true (for `_formatted` indexer snippets), only literal `<mark>...</mark>`
 * pairs become `<mark>` elements; every other tag or HTML character is rendered as escaped text
 * by React. Unclosed trailing `<mark>` tags (for example after snippet truncation) still close
 * cleanly so raw tag text never leaks into the UI.
 */
export function HighlightedSearchText({ text, allowMarks = true }: { text: string; allowMarks?: boolean }): ReactNode {
  if (!text) return null;
  if (!allowMarks || !text.includes("<")) {
    return text;
  }

  const nodes: ReactNode[] = [];
  let cursor = 0;
  let key = 0;

  while (cursor < text.length) {
    const open = text.indexOf(MARK_OPEN, cursor);
    if (open === -1) {
      nodes.push(<Fragment key={key++}>{text.slice(cursor)}</Fragment>);
      break;
    }
    if (open > cursor) {
      nodes.push(<Fragment key={key++}>{text.slice(cursor, open)}</Fragment>);
    }
    const contentStart = open + MARK_OPEN.length;
    const close = text.indexOf(MARK_CLOSE, contentStart);
    if (close === -1) {
      const rest = text.slice(contentStart);
      if (rest) {
        nodes.push(<mark key={key++}>{rest}</mark>);
      }
      break;
    }
    const highlighted = text.slice(contentStart, close);
    if (highlighted) {
      nodes.push(<mark key={key++}>{highlighted}</mark>);
    }
    cursor = close + MARK_CLOSE.length;
  }

  return nodes;
}

/** Remove only search highlight `<mark>` / `</mark>` wrappers without stripping arbitrary user text. */
export function stripSearchMarkTags(text: string): string {
  return text.replace(/<\/?mark>/g, "");
}

const CHAT_ATTACHMENTS_OPEN = "<chat-attachments>";
const CHAT_ATTACHMENTS_CLOSE = "</chat-attachments>";

function stripChatAttachmentsBlocks(text: string): string {
  const lower = text.toLowerCase();
  const firstOpen = lower.indexOf(CHAT_ATTACHMENTS_OPEN);
  const firstClose = lower.indexOf(CHAT_ATTACHMENTS_CLOSE);
  if (firstOpen === -1 && firstClose === -1) {
    return text;
  }

  let cursor = 0;
  let out = "";
  if (firstClose !== -1 && (firstOpen === -1 || firstClose < firstOpen)) {
    out += " ";
    cursor = firstClose + CHAT_ATTACHMENTS_CLOSE.length;
  }

  while (cursor < text.length) {
    const open = lower.indexOf(CHAT_ATTACHMENTS_OPEN, cursor);
    if (open === -1) {
      out += text.slice(cursor);
      break;
    }
    out += text.slice(cursor, open);
    out += " ";
    const close = lower.indexOf(CHAT_ATTACHMENTS_CLOSE, open + CHAT_ATTACHMENTS_OPEN.length);
    if (close === -1) {
      break;
    }
    cursor = close + CHAT_ATTACHMENTS_CLOSE.length;
  }
  return out;
}

function stripHtmlComments(text: string): string {
  if (!text.includes("<!--")) {
    return text;
  }
  let cursor = 0;
  let out = "";
  while (cursor < text.length) {
    const open = text.indexOf("<!--", cursor);
    if (open === -1) {
      out += text.slice(cursor);
      break;
    }
    const close = text.indexOf("-->", open + 4);
    if (close === -1) {
      out += text.slice(cursor);
      break;
    }
    out += text.slice(cursor, open);
    out += " ";
    cursor = close + 3;
  }
  return out;
}

function slicePreservingMarkTags(text: string, maxChars: number, allowMarks: boolean): string {
  if (text.length <= maxChars) {
    return text;
  }
  if (!allowMarks) {
    return text.slice(0, maxChars);
  }
  const minTagStart = Math.max(0, maxChars - (MARK_CLOSE.length - 1));
  for (let pos = maxChars - 1; pos >= minTagStart; pos -= 1) {
    if (text[pos] !== "<") {
      continue;
    }
    if (text.startsWith(MARK_OPEN, pos) && pos + MARK_OPEN.length > maxChars) {
      return text.slice(0, pos);
    }
    if (text.startsWith(MARK_CLOSE, pos) && pos + MARK_CLOSE.length > maxChars) {
      return text.slice(0, pos + MARK_CLOSE.length);
    }
    break;
  }
  return text.slice(0, maxChars);
}

/**
 * Clean a search snippet for display (stripping `<chat-attachments>` manifests
 * and `<!-- ... -->` HTML comments the way `cleanCandidateText` does) and slice
 * to `maxChars` without splitting a `<mark>` or `</mark>` highlight tag.
 */
export function formatSearchSnippet(text: string, maxChars: number, allowMarks: boolean): string {
  if (!text) {
    return "";
  }
  const stripped = stripHtmlComments(stripChatAttachmentsBlocks(text));
  const cleaned = stripped === text ? text : stripped.replace(/\s+/g, " ").trim();
  return slicePreservingMarkTags(cleaned, maxChars, allowMarks);
}
