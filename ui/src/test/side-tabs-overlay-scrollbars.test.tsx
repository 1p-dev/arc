/** @vitest-environment jsdom */
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QuietScroller } from "@/components/QuietScroller";
import LineHighlightView from "@/components/workspace/LineHighlightView";

// Mock ResizeObserver for jsdom so OverlayScrollbar mounts cleanly without throwing.
class FakeResizeObserver {
  observe() {}
  disconnect() {}
  unobserve() {}
}

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
}

afterEach(() => {
  cleanup();
});

describe("QuietScroller axis support and side-tab overlay scrollbars", () => {
  it("supports horizontal-only axis='x' without mounting a vertical bar", () => {
    const { container } = render(
      <QuietScroller axis="x" className="overflow-x-auto">
        <div style={{ width: 1200 }}>Wide strip</div>
      </QuietScroller>,
    );
    const scroller = container.querySelector(".scrollbar-none");
    expect(scroller).not.toBeNull();
    expect(scroller?.className).toContain("overflow-x-auto");

    // Simulate horizontal overflow so OverlayScrollbar mounts its x track.
    Object.defineProperty(scroller!, "scrollWidth", { value: 1200, configurable: true });
    Object.defineProperty(scroller!, "clientWidth", { value: 300, configurable: true });
    Object.defineProperty(scroller!, "scrollHeight", { value: 40, configurable: true });
    Object.defineProperty(scroller!, "clientHeight", { value: 40, configurable: true });
    act(() => {
      scroller!.dispatchEvent(new Event("scroll"));
    });

    expect(container.querySelector('[data-overlay-scrollbar][data-axis="x"]')).not.toBeNull();
    expect(container.querySelector('[data-overlay-scrollbar][data-axis="y"]')).toBeNull();
  });

  it("wraps LineHighlightView's code body in a horizontal QuietScroller", () => {
    Element.prototype.scrollIntoView = vi.fn();
    const { container } = render(
      <LineHighlightView
        content={"const shortLine = 1;\nconst longLine = 'a'.repeat(400);"}
        start={2}
        onDismiss={() => {}}
      />,
    );
    const scroller = container.querySelector(".scrollbar-none.overflow-x-auto");
    expect(scroller).not.toBeNull();
    expect(scroller?.textContent).toContain("const longLine");
  });
});
