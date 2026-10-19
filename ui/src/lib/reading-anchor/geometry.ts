/**
 * Keeping the reader's place when one view of a file gives way to another: the reading view to an editor, the rich
 * editor to the raw text, an editor back to the reading view. The views lay the text out differently (the editor
 * has its own type, padding and toolbar), so a place is the text at a height in the view, not a pixel offset: an
 * offset into the file's LF-only text (source-text.ts), and how far below the top of the visible area it sat.
 */

/** A stretch of the file drawn as one box: a Markdown block, a run of editor blocks, a line. */
export interface Segment {
  /** Where its text starts and ends: offsets into the file's LF-only text. */
  start: number;
  end: number;
  /** Where its box is in the scroller's content, in scrollTop pixels. */
  top: number;
  bottom: number;
}

export interface ReadingAnchor {
  /** The text kept in place: an offset into the file's LF-only text. */
  offset: number;
  /** How far below the top of the visible area that text sat, in pixels. */
  y: number;
  /** Where the caret goes in an editor, an offset; null for the start of the first block in view. */
  caret: number | null;
}

/** The offset of the text at height `y`: through its box in proportion, or the start of the next box below a gap. */
export function offsetAtY(segments: readonly Segment[], y: number): number {
  for (const segment of segments) {
    if (y < segment.top) return segment.start;
    if (y < segment.bottom) {
      const share = (y - segment.top) / (segment.bottom - segment.top);
      return Math.round(segment.start + share * (segment.end - segment.start));
    }
  }
  return segments.length > 0 ? segments[segments.length - 1].end : 0;
}

/** The height of the text at `offset`: through its box in proportion, or the top of the next box between boxes. */
export function yOfOffset(segments: readonly Segment[], offset: number): number {
  let index = -1;
  for (let i = 0; i < segments.length && segments[i].start <= offset; i += 1) index = i;
  if (index < 0) return segments.length > 0 ? segments[0].top : 0;
  const segment = segments[index];
  if (offset > segment.end) return index + 1 < segments.length ? segments[index + 1].top : segment.bottom;
  const span = segment.end - segment.start;
  return span > 0 ? segment.top + ((offset - segment.start) / span) * (segment.bottom - segment.top) : segment.top;
}

/** The view's place as it stands: the text at the top of the visible area, and where its caret is, if it has one. */
export function anchorAtTop(segments: readonly Segment[], scrollTop: number, caret: number | null): ReadingAnchor | null {
  if (segments.length === 0) return null;
  const offset = offsetAtY(segments, scrollTop);
  return { offset, y: yOfOffset(segments, offset) - scrollTop, caret };
}

/** The scrollTop that puts the anchor's text back at its height, never part-way into the margin above the first box. */
export function scrollTopFor(segments: readonly Segment[], anchor: ReadingAnchor, maxScroll: number): number {
  if (segments.length === 0) return 0;
  const target = yOfOffset(segments, anchor.offset) - anchor.y;
  if (target <= segments[0].top) return 0;
  return Math.round(Math.min(target, Math.max(0, maxScroll)));
}

/**
 * Where the caret goes: where it was asked for, else the start of the first box whose top is in view, so typing
 * does not move the view; failing that (one box taller than the view), a third of the way down the view.
 */
export function caretFor(segments: readonly Segment[], anchor: ReadingAnchor | null, scrollTop: number, viewHeight: number): number {
  if (anchor?.caret != null) return anchor.caret;
  for (const segment of segments) {
    if (segment.top < scrollTop - 1) continue;
    if (segment.top < scrollTop + viewHeight) return segment.start;
    break;
  }
  return offsetAtY(segments, scrollTop + viewHeight / 3);
}
