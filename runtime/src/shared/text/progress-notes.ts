/**
 * The progress-note line, as the runtime knows it.
 *
 * A line an agent starts with `[*]` is a progress note: a few words about what
 * it is doing, which the web chat shows on the progress line and keeps out of
 * the answer (the channel skills teach the marker, `channel-webchat` in
 * full). The grammar was written in the ui (`ui/src/lib/progress-entries.ts`,
 * `splitProgressNotes`) and had no runtime reader, because nothing in the
 * runtime needed to tell a note from the answer. Text that LEAVES THE
 * INSTANCE does: on another installation there is no progress line, so a note
 * arrives as a stray line in the middle of the answer
 * (`a2a/projection/public.ts`).
 *
 * ONE RUNTIME OWNER, HELD EQUAL TO THE UI'S. The runtime cannot import ui code,
 * so this is the pinned copy the canon rule allows, and
 * `progress-notes.ui-parity.test.ts` holds the marker, the line test and the
 * stripped text equal to the ui's over a corpus.
 *
 * TWO DELIBERATE DIFFERENCES, both because this reads FINISHED text and the ui
 * reads text that is still arriving:
 * - A last line that is only `[` or `[*` is a marker still streaming to the ui,
 *   and is prose here.
 * - A line inside a fenced code block is never a note here. The ui draws code
 *   it has removed a line from and a person can see that; a peer cannot, and
 *   code that crosses must cross whole.
 *
 * Only WHOLE LINES are ever removed. The marker inside a sentence is a
 * sentence.
 *
 * A channel's draft preview, edited in place while a reply streams, reads text
 * that is still arriving too, so `stripProgressNoteLinesFromDraft` reads a
 * half-arrived marker as the ui does. Where the runtime applies these to text
 * leaving for a channel: `infra/outbound/progress-notes.ts`.
 */

import { findCodeRegions, isInsideCode } from "./code-regions.js";

export const PROGRESS_NOTE_MARKER = "[*]";

const NOTE_LINE_RE = /^\s*\[\*\]\s?(.*)$/;
/** A marker still arriving: "[" or "[*" alone on the last line (the ui's `NOTE_MARKER_PREFIX_RE`). */
const NOTE_MARKER_ARRIVING_RE = /^\s*\[\*?$/;

/** Is this one line, taken by itself, a progress note? */
export function isProgressNoteLine(line: string): boolean {
  return NOTE_LINE_RE.test(line);
}

/**
 * The text with every progress-note line removed.
 *
 * Returns the input unchanged, as the same string, when it holds no note: the
 * caller can tell by identity that nothing was touched. Where a note stood
 * between two blank lines one of them goes with it, so the prose does not keep
 * a double gap as the only trace of what was removed. Blank lines at either end
 * are dropped for the same reason. An input that was ONLY notes answers the
 * empty string.
 */
export function stripProgressNoteLines(text: string): string {
  return stripNoteLines(text, false);
}

/**
 * The same for a reply that is STILL ARRIVING, as a channel's draft preview
 * shows it while the reply streams.
 *
 * One difference: a last line that is only `[` or `[*` goes too, read as a
 * note's marker half-way through arriving, exactly as the ui's progress line
 * reads it. Shown, it would flash in the preview and vanish at the next edit,
 * once the rest of the marker arrived.
 */
export function stripProgressNoteLinesFromDraft(text: string): string {
  return stripNoteLines(text, true);
}

function stripNoteLines(text: string, arriving: boolean): string {
  const lastLineStart = text.lastIndexOf("\n") + 1;
  const markerArriving = arriving && NOTE_MARKER_ARRIVING_RE.test(text.slice(lastLineStart));
  if (!text.includes(PROGRESS_NOTE_MARKER) && !markerArriving) {
    return text;
  }
  // Fenced blocks only. The same owner also finds inline spans, and one stray
  // backtick pairs with the next one lines later, which would shelter every
  // note between them.
  const fenced = findCodeRegions(text).filter((region) => /^(?:```|~~~)/.test(text.slice(region.start)));
  const kept: string[] = [];
  let removedAny = false;
  let afterRemoval = false;
  let offset = 0;
  for (const line of text.split("\n")) {
    const lineStart = offset;
    offset += line.length + 1;
    const isNote = isProgressNoteLine(line) || (markerArriving && lineStart === lastLineStart);
    if (isNote && !isInsideCode(lineStart + line.indexOf("["), fenced)) {
      removedAny = true;
      afterRemoval = true;
      continue;
    }
    if (afterRemoval && line.trim() === "") {
      const previous = kept.at(-1);
      if (previous === undefined || previous.trim() === "") {
        continue;
      }
    }
    afterRemoval = false;
    kept.push(line);
  }
  if (!removedAny) {
    return text;
  }
  while (kept.length > 0 && kept[0]?.trim() === "") {
    kept.shift();
  }
  while (kept.length > 0 && kept.at(-1)?.trim() === "") {
    kept.pop();
  }
  return kept.join("\n");
}
