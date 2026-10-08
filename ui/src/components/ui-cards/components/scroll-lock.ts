/**
 * The scroll lock the fan takes while it is open, on the element that really
 * scrolls under the card: in the chat that is the stream's own container, not
 * the document (the document never scrolls there), and only the document in a
 * page that scrolls as a whole.
 *
 * The lock hides the container's overflow and, when the container shows a
 * scrollbar that takes room, keeps that room with `scrollbar-gutter: stable`
 * for the whole lock (a gutter the container already keeps stable, on one
 * edge or both, is left as it is), so nothing beside or under it moves at open or at close
 * (the operator saw the chat jump right as the fan closed, 2026-10-08: the old
 * lock reserved a gutter on the page, which had none, and dropped it on
 * close). Release puts back the container's own inline values exactly.
 */

/** Whether an element scrolls vertically now: its overflow lets it, and it holds more than it shows. */
function scrolls(el: HTMLElement): boolean {
  const style = getComputedStyle(el);
  const overflow = style.overflowY || style.overflow;
  return (overflow === "auto" || overflow === "scroll" || overflow === "overlay") && el.scrollHeight > el.clientHeight;
}

/** The nearest ancestor that scrolls, else the document's scrolling element. */
export function scrollParent(el: Element | null): HTMLElement {
  for (let node = el?.parentElement ?? null; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    if (scrolls(node)) return node;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

/** The room the element's own vertical scrollbar takes: 0 for an overlay scrollbar or none. */
export function scrollbarWidth(el: HTMLElement): number {
  if (el === document.documentElement || el === document.scrollingElement) {
    return Math.max(0, window.innerWidth - document.documentElement.clientWidth);
  }
  const style = getComputedStyle(el);
  const borders = (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.borderRightWidth) || 0);
  return Math.max(0, el.offsetWidth - el.clientWidth - borders);
}

/** Locks the scroll under `from` and returns the release, which restores the container's inline styles exactly. */
export function lockScroll(from: Element | null): () => void {
  const target = scrollParent(from);
  const before = {
    overflow: target.style.getPropertyValue("overflow"),
    overflowPriority: target.style.getPropertyPriority("overflow"),
    gutter: target.style.getPropertyValue("scrollbar-gutter"),
    gutterPriority: target.style.getPropertyPriority("scrollbar-gutter"),
  };
  const bar = scrollbarWidth(target);
  // A gutter the container already keeps (the chat's stream keeps `stable both-edges`) stays exactly as it is:
  // writing `stable` over it dropped one edge's gutter and moved the centred column by half a scrollbar (mai).
  const style = getComputedStyle(target);
  const kept = /stable/.test(style.getPropertyValue("scrollbar-gutter") || (style as CSSStyleDeclaration & { scrollbarGutter?: string }).scrollbarGutter || "");
  target.style.setProperty("overflow", "hidden");
  if (bar > 0 && !kept) target.style.setProperty("scrollbar-gutter", "stable");
  target.setAttribute("data-uc-scroll-lock", "true");
  return () => {
    target.removeAttribute("data-uc-scroll-lock");
    if (before.overflow) target.style.setProperty("overflow", before.overflow, before.overflowPriority);
    else target.style.removeProperty("overflow");
    if (before.gutter) target.style.setProperty("scrollbar-gutter", before.gutter, before.gutterPriority);
    else target.style.removeProperty("scrollbar-gutter");
  };
}
