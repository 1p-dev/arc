import { alignBlocks } from "@/components/markdown/restore-source";

/**
 * Line ends around an editor that works in LF. The rich Markdown editor can put back the blocks nobody changed only for
 * a text without carriage returns (`rememberNote` in components/markdown/editor-io.ts), and a text box drops them. So
 * the editor is given `withLf`, and `restoreLineEnds` gives each line of the edited text its own end back.
 */

const LINE_END = /\r\n|\n|\r/g;

/** The text with every line end (CR LF, LF or a lone CR) as LF. */
export function withLf(text: string): string {
  return text.replace(LINE_END, "\n");
}

/**
 * The edited LF text with the line ends of the text it came from: a line nobody changed keeps its own, a changed or
 * new one takes that of the line whose place it has, and a file of mixed line ends stays mixed.
 */
export function restoreLineEnds(original: string, edited: string): string {
  const ends = original.match(LINE_END) ?? [];
  if (ends.every((end) => end === "\n")) return edited;
  const lines = edited.split("\n");
  const matched = alignBlocks(withLf(original).split("\n"), lines);
  let out = "";
  let place = -1;
  lines.forEach((line, index) => {
    place = matched[index] >= 0 ? matched[index] : place + 1;
    out += line;
    // The last line has no end of its own, so a line added after it ends as the one before it did.
    if (index < lines.length - 1) out += ends[Math.min(place, ends.length - 1)];
  });
  return out;
}
