import { vi } from "vitest";

/**
 * A stand-in for the browser's layout, which jsdom does not do, so a test can say which part of a document is at
 * the top of a view before and after the view is swapped for another. Every element is a block stacked under the
 * one before it; an element with no element children is as tall as its lines of text (a text box, as its value);
 * and an element styled to scroll (`overflow-auto`, `overflow-y-auto`) shows `VIEW` pixels of its content from its
 * scrollTop. Inline markup stacks too, which no browser does, but every view is laid out by the same rule, which is
 * all a test of "the same text stays at the top" needs.
 */
export const LINE = 20;
export const VIEW = 200;

const SCROLLER = /(^|\s)overflow(-y)?-auto(\s|$)/;

function isScroller(el: Element): boolean {
  return SCROLLER.test(el.getAttribute("class") ?? "");
}

function lineCount(text: string): number {
  return text.split("\n").length;
}

function height(el: Element): number {
  if (el instanceof HTMLElement && el.style.display === "none") return 0;
  if (el instanceof HTMLTextAreaElement) return LINE * lineCount(el.value);
  const kids = Array.from(el.children);
  if (kids.length === 0) return el.textContent ? LINE * lineCount(el.textContent) : 0;
  return kids.reduce((sum, kid) => sum + height(kid), 0);
}

function scrollerOf(el: Element): Element | null {
  for (let parent = el.parentElement; parent; parent = parent.parentElement) {
    if (isScroller(parent)) return parent;
  }
  return null;
}

/** How far down `el` sits in `root`'s content: the heights of everything stacked above it on the way down. */
export function yWithin(el: Element, root: Element): number {
  let y = 0;
  for (let node: Element | null = el; node && node !== root; node = node.parentElement) {
    for (let before = node.previousElementSibling; before; before = before.previousElementSibling) y += height(before);
  }
  return y;
}

function rect(top: number, h: number): DOMRect {
  return { x: 0, y: top, top, left: 0, right: 600, bottom: top + h, width: 600, height: h, toJSON: () => ({}) } as DOMRect;
}

/** Lays out every element by the rule above until the returned function is called. */
export function installFakeLayout(): () => void {
  const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (isScroller(this)) return rect(0, VIEW);
    const scroller = scrollerOf(this);
    if (!scroller) return rect(yWithin(this, document.documentElement), height(this));
    return rect(yWithin(this, scroller) - scroller.scrollTop, height(this));
  });
  const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight");
  const scrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight");
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return isScroller(this) ? VIEW : height(this);
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return Array.from(this.children).reduce((sum, kid) => sum + height(kid), 0);
    },
  });
  return () => {
    spy.mockRestore();
    delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
    delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
    if (clientHeight) Object.defineProperty(Element.prototype, "clientHeight", clientHeight);
    if (scrollHeight) Object.defineProperty(Element.prototype, "scrollHeight", scrollHeight);
  };
}

/** The scroller a view draws `el` in. */
export function scrollerAround(el: Element): HTMLElement {
  const scroller = scrollerOf(el);
  if (!(scroller instanceof HTMLElement)) throw new Error("not inside a scroller");
  return scroller;
}

/** Where `el`'s top is from the top of its scroller's visible area: 0 when it is the first thing in view. */
export function topInView(el: Element): number {
  const scroller = scrollerAround(el);
  return yWithin(el, scroller) - scroller.scrollTop;
}
