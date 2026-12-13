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
export function HighlightedSearchText({
  text,
  allowMarks = true,
}: {
  text: string;
  allowMarks?: boolean;
}): ReactNode {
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
