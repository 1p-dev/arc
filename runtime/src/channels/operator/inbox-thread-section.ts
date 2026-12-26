/**
 * The "Recent inbox thread" part of the context an inbox reply's turn is given.
 *
 * A reply can wait in its chat's queue while the turn before it is still answering, so the part is written once when
 * the reply is queued and again just before its turn runs (`gateway/inbox-reply-thread-refresh.ts`). The queued row
 * records where the part stands instead of having it searched for: the entry's own text comes before it, and an agent
 * may have written the same heading there.
 */

const HEADING = "\nRecent inbox thread:";

/** Where a queued reply's context holds its thread lines, and the entry they are read from. */
export type InboxThreadSection = {
  requestId: string;
  /** Offsets into the context text. Equal when the entry had no earlier exchange when the reply was queued. */
  start: number;
  end: number;
};

/** Pure. The part as it stands in the context, with its leading line break; empty when there are no lines. */
export function renderInboxThreadSection(lines: readonly string[]): string {
  return lines.length > 0 ? [HEADING, ...lines.map((line) => `- ${line}`)].join("\n") : "";
}

/** Pure. `text` with its thread part written from `lines`, or undefined when `section` does not point at one. */
export function replaceInboxThreadSection(
  text: string,
  section: InboxThreadSection,
  lines: readonly string[],
): string | undefined {
  const { start, end } = section;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > text.length) {
    return undefined;
  }
  if (end > start && !text.startsWith(`${HEADING}\n`, start)) {
    return undefined;
  }
  return `${text.slice(0, start)}${renderInboxThreadSection(lines)}${text.slice(end)}`;
}
