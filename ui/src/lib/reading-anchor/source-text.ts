/**
 * A place in a file, counted the same way by every view of it. The reading view, the rich editor and a text box lay
 * a file out differently, so a place passes between them as an offset into the file's text with every line ending
 * counted as one "\n": a text box hands back LF only, while a file read from disk, and its Markdown parse, keep CR LF.
 */

/** The text with each CR LF as LF, as a text box holds it. */
export function lfText(text: string): string {
  return text.includes("\r\n") ? text.replace(/\r\n/g, "\n") : text;
}

/** Turns an offset in `text`, which may hold CR LF, into the same place in its LF-only form. */
export function lfOffsets(text: string): (offset: number) => number {
  const returns: number[] = [];
  for (let at = text.indexOf("\r\n"); at !== -1; at = text.indexOf("\r\n", at + 2)) returns.push(at);
  if (returns.length === 0) return (offset) => offset;
  return (offset) => {
    let low = 0;
    let high = returns.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (returns[mid] < offset) low = mid + 1;
      else high = mid;
    }
    return offset - low;
  };
}

/** Where each line of `text` starts and ends (before its "\n"), in its LF-only form: one entry per line. */
export function lineRanges(text: string): { start: number; end: number }[] {
  const lf = lfText(text);
  const ranges: { start: number; end: number }[] = [];
  let start = 0;
  for (let at = lf.indexOf("\n"); at !== -1; at = lf.indexOf("\n", start)) {
    ranges.push({ start, end: at });
    start = at + 1;
  }
  ranges.push({ start, end: lf.length });
  return ranges;
}
