/** @vitest-environment jsdom */

import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OverlayScrollbar } from "@/components/OverlayScrollbar";

class ResizeObserverMock {
  observe() {}
  disconnect() {}
}

class MutationObserverMock {
  observe() {}
  disconnect() {}
}

describe("OverlayScrollbar", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", ResizeObserverMock);
    vi.stubGlobal("MutationObserver", MutationObserverMock);
    vi.stubGlobal("PointerEvent", MouseEvent);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("registers an upward drag as operator intent before moving the viewport", () => {
    const scroller = document.createElement("div");
    Object.defineProperties(scroller, {
      scrollTop: { configurable: true, writable: true, value: 1_000 },
      scrollHeight: { configurable: true, value: 2_000 },
      clientHeight: { configurable: true, value: 500 },
    });
    const intent: Array<{ deltaY: number; scrollTop: number }> = [];
    const { container } = render(
      <OverlayScrollbar
        scrollRef={{ current: scroller }}
        alwaysVisible
        onScrollIntent={(deltaY) => intent.push({ deltaY, scrollTop: scroller.scrollTop })}
      />,
    );
    const track = container.querySelector<HTMLElement>("[data-overlay-scrollbar]");
    expect(track).not.toBeNull();
    Object.assign(track!, {
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
    });

    fireEvent.pointerDown(track!, { pointerId: 1, clientY: 300 });
    fireEvent.pointerMove(track!, { pointerId: 1, clientY: 250 });

    expect(intent).toHaveLength(1);
    expect(intent[0].deltaY).toBeLessThan(0);
    expect(intent[0].scrollTop).toBe(1_000);
    expect(scroller.scrollTop).toBeLessThan(1_000);
  });

  it("scrolls along the bottom on the x axis, reading the width metrics", () => {
    const scroller = document.createElement("div");
    Object.defineProperties(scroller, {
      scrollLeft: { configurable: true, writable: true, value: 0 },
      scrollWidth: { configurable: true, value: 2_000 },
      clientWidth: { configurable: true, value: 500 },
      scrollHeight: { configurable: true, value: 100 },
      clientHeight: { configurable: true, value: 100 },
    });
    const { container } = render(<OverlayScrollbar scrollRef={{ current: scroller }} axis="x" alwaysVisible />);
    const track = container.querySelector<HTMLElement>("[data-overlay-scrollbar]");
    expect(track?.getAttribute("data-axis")).toBe("x");
    Object.assign(track!, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
    fireEvent.pointerDown(track!, { pointerId: 1, clientX: 100 });
    fireEvent.pointerMove(track!, { pointerId: 1, clientX: 150 });
    expect(scroller.scrollLeft).toBeGreaterThan(0);
  });
});
