/**
 * Whether a record holds the words a page searches for (A-1126-23): what Live arc's Tasks search reaches on the rows
 * it draws, for the rows it has not read. That is the title (or, with none, the summary its row is titled by), the
 * owner and the id, compared case-folded, each also with its division ids read as the page shows them ("Arc runtime"
 * for `arc-000000000000`, the name an arc gives a division by its id).
 */
import type { ParsedRecord } from "./parse.js";

/** The longest text a search takes: a page's search box, never a document. */
export const RECORD_SEARCH_MAX_CHARS = 200;

const DIVISION_IDS = /\b[a-z][a-z0-9]*(?:-[a-z0-9]+)*?-[0-9a-f]{12}\b/g;

/** A division id as the page names it: its start, dashes as spaces, the first letter a capital. */
function divisionNameOf(id: string): string {
  const start = /^([a-z][a-z0-9-]*?)-[0-9a-f]{8,}$/i.exec(id)?.[1] ?? id;
  const words = start.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function shown(text: string, divisionNames?: ReadonlyMap<string, string>): string {
  return text.replace(DIVISION_IDS, (id) => divisionNames?.get(id)?.trim() || divisionNameOf(id));
}

/** `words` already trimmed and lower-cased; an empty search holds every record. */
export function recordHolds(
  record: ParsedRecord,
  words: string,
  divisionNames?: ReadonlyMap<string, string>,
): boolean {
  if (!words) {
    return true;
  }
  const titled = record.title && record.title !== record.id;
  const texts = [titled ? record.title : record.summary, record.owner ?? "", record.id];
  return texts.some(
    (text) => text.toLowerCase().includes(words) || shown(text, divisionNames).toLowerCase().includes(words),
  );
}
