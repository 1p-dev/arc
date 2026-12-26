/** @vitest-environment jsdom */
/**
 * A scroller whose bars take no room (the operator's principles of 25 Nov 2026, "quiet scroll bars"): the native bar
 * hidden, the scroller filling a `relative` frame that takes its place in the layout, its ref and data attributes its
 * own, and an overlay bar per axis that overflows. jsdom has no layout: overflow is stood in for on the scroller.
 */
import { act, render } from "@testing-library/react";
import { createRef } from "react";
import { describe, expect, it } from "vitest";

import { QuietScroller } from "./QuietScroller";

/** Makes `el` overflow its box both ways, as a long file or a wide table does, and scrolls it, which its bars measure. */
function overflow(el: HTMLElement) {
  for (const [key, value] of Object.entries({ scrollHeight: 2000, clientHeight: 300, scrollWidth: 1200, clientWidth: 400 })) {
    Object.defineProperty(el, key, { configurable: true, get: () => value });
  }
  act(() => {
    el.dispatchEvent(new Event("scroll"));
  });
}

describe("QuietScroller", () => {
  it("hides the native bar on a scroller that fills a relative frame, with the layout on the frame", () => {
    const ref = createRef<HTMLDivElement>();
    const { container } = render(
      <QuietScroller ref={ref} frameClassName="flex-1" className="overflow-y-auto p-4" data-anchor-scroller="">
        <p>Body</p>
      </QuietScroller>,
    );
    const frame = container.firstElementChild as HTMLElement;
    const scroller = frame.firstElementChild as HTMLElement;
    expect(frame.className).toMatch(/\brelative\b/);
    expect(frame.className).toMatch(/\bflex\b/);
    expect(frame.className).toMatch(/\bflex-col\b/);
    expect(frame.className).toMatch(/\bmin-h-0\b/);
    expect(frame.className).toMatch(/\bflex-1\b/);
    expect(scroller.className).toMatch(/\bscrollbar-none\b/);
    expect(scroller.className).toMatch(/\bmin-h-0\b/);
    expect(scroller.className).toMatch(/\bflex-auto\b/);
    expect(scroller.className).toMatch(/\boverflow-y-auto\b/);
    // The scroller, not the frame, is the ref and the reading place's scroller.
    expect(ref.current).toBe(scroller);
    expect(scroller).toHaveAttribute("data-anchor-scroller", "");
    expect(frame).not.toHaveAttribute("data-anchor-scroller");
  });

  it("draws an overlay bar down the side, and along the bottom too for both axes, only when it overflows", () => {
    const { container, rerender } = render(<QuietScroller className="overflow-auto">Body</QuietScroller>);
    const scroller = () => container.firstElementChild!.firstElementChild as HTMLElement;
    expect(container.querySelectorAll("[data-overlay-scrollbar]")).toHaveLength(0);
    overflow(scroller());
    expect([...container.querySelectorAll("[data-overlay-scrollbar]")].map((bar) => bar.getAttribute("data-axis"))).toEqual(["y"]);

    rerender(
      <QuietScroller axis="both" className="overflow-auto">
        Body
      </QuietScroller>,
    );
    overflow(scroller());
    expect([...container.querySelectorAll("[data-overlay-scrollbar]")].map((bar) => bar.getAttribute("data-axis")).sort()).toEqual(["x", "y"]);
  });
});
