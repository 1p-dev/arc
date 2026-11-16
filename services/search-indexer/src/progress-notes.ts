/**
 * Progress notes, kept out of what search indexes.
 *
 * A line an agent starts with `[*]` is a progress note: a few words about what
 * it is doing ("[*] Checking whether..."), which the web chat shows on its
 * progress line and keeps out of the answer. Indexed as the reply's text, the
 * notes turned up as search results of their own (Frank, 2026-11-15).
 *
 * A PINNED COPY. The owner is the runtime's
 * `runtime/src/shared/text/progress-notes.ts` (`stripProgressNoteLines`, the
 * finished-text reading: a line inside a fenced code block is never a note,
 * and only whole lines go), which this service cannot import: it is built on
 * its own. `progress-notes.indexer-parity.test.ts` beside the owner holds this
 * copy's answers equal to the owner's over a corpus, so a change to the
 * grammar fails there until both move.
 */

export const PROGRESS_NOTE_MARKER = "[*]";

const NOTE_LINE_RE = /^\s*\[\*\]\s?(.*)$/;
const FENCED_BLOCK_RE = /(^|\n)(```|~~~)[^\n]*\n[\s\S]*?(?:\n\2(?:\n|$)|$)/g;

/** Is this one line, taken by itself, a progress note? */
export function isProgressNoteLine(line: string): boolean {
  return NOTE_LINE_RE.test(line);
}

/**
 * The text with every progress-note line removed, the same string when it
 * holds none. Where a note stood between two blank lines one of them goes with
 * it, blank lines at either end are dropped, and text that was only notes
 * answers the empty string.
 */
export function stripProgressNoteLines(text: string): string {
  if (!text.includes(PROGRESS_NOTE_MARKER)) return text;
  const fenced: Array<{ start: number; end: number }> = [];
  for (const match of text.matchAll(FENCED_BLOCK_RE)) {
    const start = (match.index ?? 0) + match[1].length;
    fenced.push({ start, end: start + match[0].length - match[1].length });
  }
  const insideFence = (pos: number) => fenced.some((region) => pos >= region.start && pos < region.end);

  const kept: string[] = [];
  let removedAny = false;
  let afterRemoval = false;
  let offset = 0;
  for (const line of text.split("\n")) {
    const lineStart = offset;
    offset += line.length + 1;
    if (isProgressNoteLine(line) && !insideFence(lineStart + line.indexOf("["))) {
      removedAny = true;
      afterRemoval = true;
      continue;
    }
    if (afterRemoval && line.trim() === "") {
      const previous = kept.at(-1);
      if (previous === undefined || previous.trim() === "") continue;
    }
    afterRemoval = false;
    kept.push(line);
  }
  if (!removedAny) return text;
  while (kept.length > 0 && kept[0]?.trim() === "") kept.shift();
  while (kept.length > 0 && kept.at(-1)?.trim() === "") kept.pop();
  return kept.join("\n");
}
