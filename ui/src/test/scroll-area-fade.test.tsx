/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCROLL_FADE_DELAY_MS, ScrollArea } from "@/components/ui/scroll-area";
import { scrollFadeThumbClass } from "@/lib/scroll-fade";

/**
 * The subtle, fading scrollbar (operator, 2026-09-24: "make the scroll bars
 * subtle and fade in / out"). The area marks itself `data-scrolling` while it
 * scrolls and for SCROLL_FADE_DELAY_MS after, which is what shows the thumb;
 * the pointer over the area shows it too (a CSS hover rule, in the classes).
 * Radix draws the thumb only once it has measured real overflow, which jsdom
 * never reports, so the thumb's classes are held through the function that
 * builds them.
 */

function renderArea(props: Parameters<typeof ScrollArea>[0] = {}) {
  const view = render(
    <ScrollArea fadeScrollbar viewportProps={{ "aria-label": "Fixture news" }} {...props}>
      <p>Long content</p>
    </ScrollArea>,
  );
  const root = view.container.firstElementChild as HTMLElement;
  const viewport = view.getByLabelText("Fixture news");
  return { root, viewport };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("a fading ScrollArea", () => {
  it("marks itself scrolling while it scrolls, and clears it a second after scrolling stops", () => {
    const { root, viewport } = renderArea();
    expect(root).not.toHaveAttribute("data-scrolling");

    fireEvent.scroll(viewport);
    expect(root).toHaveAttribute("data-scrolling");
    act(() => vi.advanceTimersByTime(SCROLL_FADE_DELAY_MS - 1));
    expect(root).toHaveAttribute("data-scrolling");
    act(() => vi.advanceTimersByTime(1));
    expect(root).not.toHaveAttribute("data-scrolling");
  });

  it("keeps the mark while scrolling goes on, counting the delay from the last scroll", () => {
    const { root, viewport } = renderArea();
    fireEvent.scroll(viewport);
    act(() => vi.advanceTimersByTime(SCROLL_FADE_DELAY_MS - 100));
    fireEvent.scroll(viewport);
    act(() => vi.advanceTimersByTime(SCROLL_FADE_DELAY_MS - 100));
    expect(root).toHaveAttribute("data-scrolling");
    act(() => vi.advanceTimersByTime(100));
    expect(root).not.toHaveAttribute("data-scrolling");
  });

  it("makes the viewport focusable, so the keyboard can scroll it, and still calls the caller's onScroll", () => {
    const onScroll = vi.fn();
    const { viewport } = renderArea({ viewportProps: { "aria-label": "Fixture news", onScroll } });
    expect(viewport).toHaveAttribute("tabindex", "0");
    fireEvent.scroll(viewport);
    expect(onScroll).toHaveBeenCalledTimes(1);
  });

  it("builds a thin, faded thumb, and drops the fade with reduced motion", () => {
    const moving = scrollFadeThumbClass(false);
    expect(moving).toContain("opacity-0");
    expect(moving).toContain("group-data-[scrolling]/scroll:opacity-100");
    expect(moving).toContain("group-hover/scroll:opacity-100");
    expect(moving).toContain("transition-opacity");

    const still = scrollFadeThumbClass(true);
    expect(still).toContain("opacity-0");
    expect(still).toContain("group-data-[scrolling]/scroll:opacity-100");
    expect(still).not.toContain("transition");
  });
});

describe("a plain ScrollArea", () => {
  it("is left as it was: no scrolling mark and no focus stop", () => {
    const view = render(
      <ScrollArea viewportProps={{ "aria-label": "Plain" }}>
        <p>Content</p>
      </ScrollArea>,
    );
    const root = view.container.firstElementChild as HTMLElement;
    const viewport = view.getByLabelText("Plain");
    fireEvent.scroll(viewport);
    expect(root).not.toHaveAttribute("data-scrolling");
    expect(viewport).not.toHaveAttribute("tabindex");
  });
});
