import type React from "react";
import { ANCHOR_SCROLLER, captureIn, offsetAtPoint, pointAt, readingSegments, scrollToAnchor } from "@/lib/reading-anchor/dom";
import { yOfOffset, type ReadingAnchor } from "@/lib/reading-anchor/geometry";
import { lfText } from "@/lib/reading-anchor/source-text";

/**
 * The file tab's reading view, keeping the reader's place: read before it gives way to an editor or a reload, put back
 * when it is drawn again, and a double-click in its text, which opens the editor there. The views mark their scroller
 * and their text (FileViewer, CodeViewer, LineHighlightView); an HTML page in its frame has neither.
 */

function readingScroller(container: HTMLElement | null): HTMLElement | null {
  return container?.querySelector<HTMLElement>(`[${ANCHOR_SCROLLER}]`) ?? null;
}

/** Whether the reading view on screen can show a place. */
export function canShowPlace(container: HTMLElement | null): boolean {
  return readingScroller(container) !== null;
}

/** The text at the top of the reading view. */
export function readingPlace(container: HTMLElement | null): ReadingAnchor | null {
  const scroller = readingScroller(container);
  return scroller ? captureIn(scroller, readingSegments(scroller)) : null;
}

/** Scrolls the reading view so the place's text is back at its height. */
export function showReadingPlace(container: HTMLElement | null, place: ReadingAnchor) {
  const scroller = readingScroller(container);
  if (scroller) scrollToAnchor(scroller, readingSegments(scroller), place);
}

// A double-click on these does what they do, not edit.
const CONTROLS = "a, button, input, textarea, select, summary, label, [role='button'], [contenteditable='true']";

/**
 * The place a double-click in the reading view's text opens the editor at: the caret on the clicked character and
 * that text kept at the height it was clicked at. Null away from the text, or on a link or a control.
 */
export function placeAtDoubleClick(container: HTMLElement | null, event: React.MouseEvent, fileText: string): ReadingAnchor | null {
  const target = event.target instanceof Element ? event.target : null;
  if (!container || !target || target.closest(CONTROLS)) return null;
  const scroller = target.closest<HTMLElement>(`[${ANCHOR_SCROLLER}]`);
  const point = pointAt(event.clientX, event.clientY);
  if (!scroller || !container.contains(scroller) || !point) return null;
  const offset = offsetAtPoint(scroller, point, lfText(fileText));
  if (offset === null) return null;
  return { offset, y: yOfOffset(readingSegments(scroller), offset) - scroller.scrollTop, caret: offset };
}
