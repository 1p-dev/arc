import { anchorAtTop, caretFor, scrollTopFor, type ReadingAnchor, type Segment } from "./geometry";
import { inkOf, sourceIndexOfInk } from "./ink";
import { lfText } from "./source-text";

/**
 * Measuring where a file's text is in a view (geometry.ts). A view marks the element it scrolls the file in, and
 * either tags its boxes with where their text is in the file (Markdown blocks, code lines) or marks a block of plain
 * text whose text is the file's. A text box has no box per line, so its lines are measured on a hidden copy.
 */

/** The element a view scrolls a file in. */
export const ANCHOR_SCROLLER = "data-anchor-scroller";
/** The attribute that marks it, to spread on the element. */
export const anchorScroller = { "data-anchor-scroller": "" } as const;
/** A box's text in the file: offsets into its LF-only text. */
export const SOURCE_START = "data-source-start";
export const SOURCE_END = "data-source-end";
/** A block of plain text whose text is the whole file's. */
export const SOURCE_TEXT = "data-source-text";

/** The attributes that tag a box with where its text is in the file. */
export function sourceRange(start: number, end: number): { "data-source-start": number; "data-source-end": number } {
  return { "data-source-start": start, "data-source-end": end };
}

/** A box's top and bottom in the scroller's content, in scrollTop pixels. */
export function boxIn(scroller: HTMLElement, el: Element): { top: number; bottom: number } {
  const view = scroller.getBoundingClientRect();
  const box = el.getBoundingClientRect();
  const top = box.top - view.top + scroller.scrollTop;
  return { top, bottom: top + box.height };
}

/** The boxes a view tagged with their place in the file, the outermost only, in document order. */
export function taggedSegments(scroller: HTMLElement): Segment[] {
  const segments: Segment[] = [];
  for (const el of scroller.querySelectorAll(`[${SOURCE_START}]`)) {
    if (el.parentElement?.closest(`[${SOURCE_START}]`)) continue;
    const start = Number(el.getAttribute(SOURCE_START));
    const end = Number(el.getAttribute(SOURCE_END));
    if (Number.isFinite(start) && Number.isFinite(end)) segments.push({ start, end, ...boxIn(scroller, el) });
  }
  return segments;
}

// What decides where a line wraps and how tall it is, copied from the text box to its stand-in.
const MIRRORED = [
  "box-sizing", "padding-top", "padding-right", "padding-bottom", "padding-left", "border-top-width",
  "border-right-width", "border-bottom-width", "border-left-width", "border-style", "font-family", "font-size",
  "font-weight", "font-style", "font-variant", "font-stretch", "letter-spacing", "word-spacing", "line-height",
  "text-transform", "text-indent", "tab-size", "white-space", "word-break", "overflow-wrap", "text-align", "direction",
];

/**
 * The lines of a text box, or of a block of plain text, as boxes. `text` is what it holds, LF only. Measured on a
 * hidden copy with the same width and type and one block per line, laid over the original's top.
 */
export function textSegments(scroller: HTMLElement, surface: HTMLElement, text: string): Segment[] {
  const style = getComputedStyle(surface);
  const mirror = document.createElement("div");
  for (const name of MIRRORED) mirror.style.setProperty(name, style.getPropertyValue(name));
  Object.assign(mirror.style, { position: "absolute", visibility: "hidden", top: "0", left: "-100000px", height: "auto" });
  mirror.style.width = `${surface.getBoundingClientRect().width}px`;
  const lines = text.split("\n");
  for (const line of lines) {
    const row = document.createElement("div");
    // A zero-width space keeps an empty line one line tall.
    row.textContent = line || "​";
    mirror.appendChild(row);
  }
  document.body.appendChild(mirror);
  try {
    const origin = boxIn(scroller, surface).top;
    const mirrorTop = mirror.getBoundingClientRect().top;
    const segments: Segment[] = [];
    let start = 0;
    Array.from(mirror.children).forEach((row, index) => {
      const box = row.getBoundingClientRect();
      const top = origin + box.top - mirrorTop;
      segments.push({ start, end: start + lines[index].length, top, bottom: top + box.height });
      start += lines[index].length + 1;
    });
    return segments;
  } finally {
    mirror.remove();
  }
}

/** The boxes of the reading view drawn in `scroller`: its tagged blocks or lines, or the lines of its plain text. */
export function readingSegments(scroller: HTMLElement): Segment[] {
  const surface = scroller.querySelector<HTMLElement>(`[${SOURCE_TEXT}]`);
  return surface ? textSegments(scroller, surface, lfText(surface.textContent ?? "")) : taggedSegments(scroller);
}

/** The view's place: the text at the top of its visible area, and its caret if it has one. */
export function captureIn(scroller: HTMLElement, segments: Segment[], caret: number | null = null): ReadingAnchor | null {
  return anchorAtTop(segments, scroller.scrollTop, caret);
}

/** Scrolls the anchor's text back to its height, and says where the caret goes. */
export function scrollToAnchor(scroller: HTMLElement, segments: Segment[], anchor: ReadingAnchor | null): number {
  if (anchor) scroller.scrollTop = scrollTopFor(segments, anchor, scroller.scrollHeight - scroller.clientHeight);
  return caretFor(segments, anchor, scroller.scrollTop, scroller.clientHeight);
}

type DomPoint = { node: Node; offset: number };

type CaretLookup = Document & {
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

/** The text position under the pointer; where the browser cannot say, the start of what a double-click selected. */
export function pointAt(x: number, y: number): DomPoint | null {
  const doc = document as CaretLookup;
  const position = doc.caretPositionFromPoint?.(x, y);
  if (position) return { node: position.offsetNode, offset: position.offset };
  const range = doc.caretRangeFromPoint?.(x, y);
  if (range) return { node: range.startContainer, offset: range.startOffset };
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const selected = selection.getRangeAt(0);
  return { node: selected.startContainer, offset: selected.startOffset };
}

/** The visible text of a box or of part of one, without its line numbers and other aria-hidden furniture. */
function inkIn(content: Range | Element): string {
  const copy = content instanceof Range ? content.cloneContents() : content.cloneNode(true);
  if (copy instanceof DocumentFragment || copy instanceof Element) {
    copy.querySelectorAll("[aria-hidden='true']").forEach((el) => el.remove());
  }
  return inkOf(copy.textContent ?? "");
}

/** The offset in the file's LF-only `text` of a point in a reading view, or null when the point is not in its text. */
export function offsetAtPoint(scroller: HTMLElement, point: DomPoint, text: string): number | null {
  const el = point.node instanceof Element ? point.node : point.node.parentElement;
  if (!el || !scroller.contains(el)) return null;
  const before = document.createRange();
  const surface = el.closest(`[${SOURCE_TEXT}]`);
  if (surface) {
    before.setStart(surface, 0);
    before.setEnd(point.node, point.offset);
    return lfText(before.toString()).length;
  }
  const box = el.closest(`[${SOURCE_START}]`);
  if (!box) return null;
  const start = Number(box.getAttribute(SOURCE_START));
  const end = Number(box.getAttribute(SOURCE_END));
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  before.setStart(box, 0);
  before.setEnd(point.node, point.offset);
  return start + sourceIndexOfInk(text.slice(start, end), inkIn(box), inkIn(before).length);
}
