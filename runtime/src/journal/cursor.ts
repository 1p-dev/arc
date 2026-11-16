import type { JournalCursor } from "./fields.js";

/**
 * A journal read's place: the `(at, id)` of the last entry it walked past.
 * The next read resumes strictly after it with a range on the same index, so
 * paging costs the same on the hundredth page as on the first. Opaque to the
 * reader, and checked as hostile input when it comes back.
 */

const CURSOR = /^([0-9a-z]{1,11})\.([0-9a-z]{1,11})$/;

export function encodeJournalCursor(cursor: JournalCursor): string {
  return `${cursor.at.toString(36)}.${cursor.id.toString(36)}`;
}

/** The cursor a reader handed back, or null when it is not one this module made. */
export function decodeJournalCursor(raw: string): JournalCursor | null {
  const match = CURSOR.exec(raw);
  if (!match) {
    return null;
  }
  const at = Number.parseInt(match[1], 36);
  const id = Number.parseInt(match[2], 36);
  return Number.isSafeInteger(at) && Number.isSafeInteger(id) ? { at, id } : null;
}
