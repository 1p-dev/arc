/**
 * The short line a row shows: the entry's `headline`, else the first line or
 * sentence of its note, cut to 60 characters at a word boundary.
 *
 * This is `fallbackHeadline` of `runtime/src/shared/headline.ts`, which
 * orchestration's headline PR (T-211471ed0c1c) adds and `ui/` is meant to
 * import. Until it merges the fallback lives here; when it does, this file
 * re-exports from there and the copy goes (the parity test pins the two).
 */

const HEADLINE_MAX_CHARS = 60;
const SENTENCE_END = /[.!?。！？](?=\s)/u;

function oneLine(text: string): string {
  return text.replace(/[ \t\r\n\u000b\u000c\u0085\u00a0\u2028\u2029]+/g, " ").trim();
}

export function fallbackHeadline(text: string): string | null {
  const firstLine = text.split(/\r\n|\r|\n|\u2028|\u2029/).find((line) => line.trim()) ?? "";
  let line = oneLine(firstLine);
  const end = SENTENCE_END.exec(line);
  if (end) line = line.slice(0, end.index + end[0].length);
  if (!line) return null;
  const chars = Array.from(line);
  if (chars.length <= HEADLINE_MAX_CHARS) return line;
  const room = chars.slice(0, HEADLINE_MAX_CHARS - 1).join("");
  const space = room.lastIndexOf(" ");
  const kept = space >= room.length / 2 ? room.slice(0, space) : room;
  return `${kept.trimEnd().replace(/[\s,;:.!?-]+$/u, "")}…`;
}

/** What to show for an entry: its own headline, else the note's first line, else nothing. */
export function rowHeadline(headline: string | null | undefined, note: string | null | undefined): string {
  const own = typeof headline === "string" ? oneLine(headline) : "";
  if (own) return own;
  return fallbackHeadline(note ?? "") ?? "";
}
