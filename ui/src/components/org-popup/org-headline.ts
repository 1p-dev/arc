import { fallbackHeadline, normalizeHeadline } from "../../../../runtime/src/shared/headline.js";

/**
 * The short line a row shows: the entry's `headline`, else the first line or
 * sentence of its note, cut to 60 characters at a word boundary. The rule is
 * `runtime/src/shared/headline.ts`, the one module the gateway keeps
 * headlines by, imported here rather than copied.
 */

export { fallbackHeadline };

/** What to show for an entry: its own headline, else the note's first line, else nothing. */
export function rowHeadline(headline: string | null | undefined, note: string | null | undefined): string {
  const own = typeof headline === "string" ? normalizeHeadline(headline).headline : null;
  return own ?? fallbackHeadline(note ?? "") ?? "";
}
