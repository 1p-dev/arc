/** Saving a text from the rich editor with every block nobody changed written back as it was (#83, ported from Fold Enterprise). */

/** A stretch of a text, as `[start, end)` offsets. */
export type Span = [number, number];
/** Each top-level block of a Markdown text. */
export type Spans = Span[];

/** A note as the editor loaded it, so a later save can put back the blocks nobody changed. */
export interface Remembered {
  original: string;
  spans: Spans;
  /** For each original block, the text the writer gives it while it is unchanged. */
  keys: string[];
  /** The whole note as the writer gives it straight after loading. */
  baseline: string;
}

/** Remember a note as loaded. `baseline` is the writer's text for the editor straight after loading, already checked to hold the same blocks in the same order as the note. */
export function rememberSource(original: string, baseline: string, blocksOf: (markdown: string) => Spans): Remembered {
  return { original, spans: blocksOf(original), keys: blocksOf(baseline).map(([start, end]) => baseline.slice(start, end)), baseline };
}

/** Between two blocks that were not neighbours in the note. */
const BLOCK_GAP = "\n\n";

/**
 * The note to save for what the writer gives now: unchanged as a whole, the original; otherwise each block the writer gives unchanged is the original's text for it, with the original's spacing between neighbours that were neighbours, and only the changed blocks are new text. The note keeps its own leading and trailing whitespace; a note that had none of its own, being empty, ends in a newline. If a block's original text would swallow what now follows it (a code fence or a comment never closed), the whole note is the writer's.
 */
export function restoreSource(memory: Remembered, written: string, blocksOf: (markdown: string) => Spans): string {
  if (written === memory.baseline) return memory.original;
  const next = blocksOf(written);
  if (next.length === 0) return "";
  const { original, spans } = memory;
  const opening = spans[0];
  const closing = spans.at(-1);
  const pieces = next.map(([start, end]) => written.slice(start, end));
  const matched = alignBlocks(memory.keys, pieces);
  let out = opening ? original.slice(0, opening[0]) : "";
  let previousOriginal = -1;
  pieces.forEach((piece, j) => {
    const i = matched[j] ?? -1;
    const from = spans[i];
    const neighbour = spans[previousOriginal];
    if (j > 0) out += neighbour && from && i === previousOriginal + 1 ? original.slice(neighbour[1], from[0]) : BLOCK_GAP;
    out += from ? original.slice(from[0], from[1]) : piece;
    previousOriginal = i;
  });
  out += closing ? original.slice(closing[1]) : "\n";
  return blocksOf(out).length === next.length ? out : `${pieces.join(BLOCK_GAP)}\n`;
}

/** The largest middle the alignment compares block by block; past it, only the unchanged start and end are kept. */
const MAX_ALIGN_CELLS = 1_000_000;

/** For each piece, the index of the original block it is unchanged from, or -1: the common start and end first, then the longest common subsequence of the middle. */
export function alignBlocks(keys: readonly string[], pieces: readonly string[]): number[] {
  const n = keys.length;
  const m = pieces.length;
  const matched = new Array<number>(m).fill(-1);
  let head = 0;
  while (head < n && head < m && keys[head] === pieces[head]) {
    matched[head] = head;
    head++;
  }
  let tail = 0;
  while (tail < n - head && tail < m - head && keys[n - 1 - tail] === pieces[m - 1 - tail]) {
    matched[m - 1 - tail] = n - 1 - tail;
    tail++;
  }
  const a = keys.slice(head, n - tail);
  const b = pieces.slice(head, m - tail);
  if (a.length === 0 || b.length === 0 || a.length * b.length > MAX_ALIGN_CELLS) return matched;
  const cols = b.length + 1;
  const table = new Uint32Array((a.length + 1) * cols);
  const longest = (x: number, y: number) => table[x * cols + y] ?? 0;
  for (let x = a.length - 1; x >= 0; x--) {
    for (let y = b.length - 1; y >= 0; y--) {
      table[x * cols + y] = a[x] === b[y] ? longest(x + 1, y + 1) + 1 : Math.max(longest(x + 1, y), longest(x, y + 1));
    }
  }
  let x = 0;
  let y = 0;
  while (x < a.length && y < b.length) {
    if (a[x] === b[y]) {
      matched[head + y] = head + x;
      x++;
      y++;
    } else if (longest(x + 1, y) >= longest(x, y + 1)) x++;
    else y++;
  }
  return matched;
}
