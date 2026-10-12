/** @vitest-environment jsdom */

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ResponsiveTab,
  ResponsiveTabHeader,
  TabHeaderOverflow,
} from "@/components/ui/responsive-tab-header";

// The header runs two observers -- one for the action collision point, one for
// the tab overflow -- so the mock has to drive every live callback. Keeping
// only the most recent one silently stopped firing the actions measurement.
let observerCallbacks: ResizeObserverCallback[] = [];
const notifyResize: ResizeObserverCallback = (entries, observer) => {
  for (const callback of [...observerCallbacks]) callback(entries, observer);
};

class ResizeObserverMock {
  private readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    observerCallbacks.push(callback);
  }

  observe() {}
  unobserve() {}
  disconnect() {
    observerCallbacks = observerCallbacks.filter((entry) => entry !== this.callback);
  }
}

describe("ResponsiveTabHeader", () => {
  beforeEach(() => {
    observerCallbacks = [];
    vi.useFakeTimers();
    vi.stubGlobal("ResizeObserver", ResizeObserverMock);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => (
      window.setTimeout(() => callback(performance.now()), 0)
    ));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("collapses at overlap and only expands after the fit is stable", () => {
    render(
      <ResponsiveTabHeader
        data-testid="tab-header"
        actions={<button type="button">Inline actions</button>}
        collapsedActions={<button type="button">Collapsed actions</button>}
        persistentActions={<button type="button">Always visible</button>}
      >
        <ResponsiveTab active>All</ResponsiveTab>
        <ResponsiveTab>Manual</ResponsiveTab>
      </ResponsiveTabHeader>,
    );

    const root = screen.getByTestId("tab-header");
    const tabs = root.querySelector<HTMLElement>("[data-tab-header-tabs]");
    const actions = root.querySelector<HTMLElement>("[data-tab-header-actions]");
    const actionSlot = root.querySelector<HTMLElement>("[data-tab-header-action-slot]");
    const persistentActions = root.querySelector<HTMLElement>("[data-tab-header-persistent-actions]");
    expect(tabs).not.toBeNull();
    expect(actions).not.toBeNull();
    expect(actionSlot).not.toBeNull();
    expect(persistentActions).not.toBeNull();

    let rootWidth = 600;
    Object.defineProperty(root, "clientWidth", { configurable: true, get: () => rootWidth });
    Object.defineProperty(tabs, "scrollWidth", { configurable: true, get: () => 320 });
    Object.defineProperty(actions, "offsetWidth", { configurable: true, get: () => 180 });
    Object.defineProperty(persistentActions, "offsetWidth", { configurable: true, get: () => 40 });

    rootWidth = 480;
    act(() => {
      notifyResize([], {} as ResizeObserver);
      vi.advanceTimersByTime(0);
    });
    expect(root).toHaveAttribute("data-actions-collapsed", "true");
    expect(actionSlot).toHaveClass("opacity-0");
    expect(screen.getByText("Inline actions")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Collapsed actions" })).not.toBeInTheDocument();

    act(() => vi.advanceTimersByTime(100));
    expect(screen.getByRole("button", { name: "Collapsed actions" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Always visible" })).toBeInTheDocument();

    rootWidth = 600;
    act(() => {
      notifyResize([], {} as ResizeObserver);
      vi.advanceTimersByTime(0);
      vi.advanceTimersByTime(50);
    });
    act(() => {
      notifyResize([], {} as ResizeObserver);
      vi.advanceTimersByTime(0);
      vi.advanceTimersByTime(49);
    });
    expect(root).toHaveAttribute("data-actions-collapsed", "true");

    act(() => vi.advanceTimersByTime(51));
    expect(root).toHaveAttribute("data-actions-collapsed", "false");
    expect(actionSlot).toHaveClass("opacity-100");
    expect(screen.queryByRole("button", { name: "Collapsed actions" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Always visible" })).toBeInTheDocument();
  });

  it("puts a leading control before the tabs, in the strip's own row", () => {
    // A detail page's back button leads its tab strip from md up
    // (planning/ui-shell, B1); it is measured with the actions so the tabs
    // and the actions make room for it.
    render(
      <ResponsiveTabHeader
        data-testid="tab-header"
        leading={<button type="button" aria-label="Back to Jobs">Back</button>}
        actions={<button type="button">Inline actions</button>}
      >
        <ResponsiveTab active>Team</ResponsiveTab>
        <ResponsiveTab>Tasks</ResponsiveTab>
      </ResponsiveTabHeader>,
    );
    const header = screen.getByTestId("tab-header");
    const leading = header.querySelector("[data-tab-header-leading]");
    expect(leading).not.toBeNull();
    expect(leading!.querySelector('button[aria-label="Back to Jobs"]')).not.toBeNull();
    expect(header.firstElementChild).toBe(leading);
    const tabs = header.querySelector("[data-tab-header-tabs]");
    expect(leading!.compareDocumentPosition(tabs!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(header.querySelector("[data-tab-header-actions]")).not.toBeNull();
  });

  it("can render a tab as a real link", () => {
    render(
      <ResponsiveTabHeader>
        <ResponsiveTab asChild active>
          <a href="/admin/engram" aria-current="page">Overview</a>
        </ResponsiveTab>
      </ResponsiveTabHeader>,
    );

    const tab = screen.getByRole("link", { name: "Overview" });
    expect(tab).toHaveAttribute("href", "/admin/engram");
    expect(tab).toHaveAttribute("aria-current", "page");
    expect(tab).not.toHaveAttribute("type");
  });

  it("centres the compact overflow trigger in a stretched tab row", () => {
    render(
      <div className="flex items-stretch">
        <ResponsiveTab active>All</ResponsiveTab>
        <TabHeaderOverflow label="More filters">
          <button type="button">Hidden filter</button>
        </TabHeaderOverflow>
      </div>,
    );

    expect(screen.getByRole("button", { name: "More filters" })).toHaveClass(
      "shrink-0",
      "self-center",
      "h-8",
    );
  });

  it("moves tabs that do not fit into the overflow menu, widest-last", () => {
    render(
      <ResponsiveTabHeader data-testid="tab-header" overflowLabel="More tabs">
        <ResponsiveTab active>All</ResponsiveTab>
        <ResponsiveTab>Support</ResponsiveTab>
        <ResponsiveTab>Research</ResponsiveTab>
      </ResponsiveTabHeader>,
    );

    const root = screen.getByTestId("tab-header");
    const measureRow = root.querySelector<HTMLElement>("[aria-hidden='true']");
    expect(measureRow).not.toBeNull();

    // 100px per tab against 260px of room: two fit once the 44px trigger is
    // accounted for, so the third moves into the menu.
    for (const child of Array.from(measureRow!.children)) {
      Object.defineProperty(child, "offsetWidth", { configurable: true, get: () => 100 });
    }
    Object.defineProperty(root, "clientWidth", { configurable: true, get: () => 260 });

    act(() => {
      notifyResize([], {} as ResizeObserver);
      vi.advanceTimersByTime(0);
    });

    const strip = root.querySelector<HTMLElement>("[data-tab-header-tabs]");
    expect(strip?.textContent).toContain("All");
    expect(strip?.textContent).not.toContain("Research");
    expect(screen.getByRole("button", { name: "More tabs" })).toBeInTheDocument();
  });

  it("puts collapsed actions in the overflow menu when no replacement is given", () => {
    render(
      <ResponsiveTabHeader
        data-testid="tab-header"
        actions={<button type="button">Refresh</button>}
      >
        <ResponsiveTab active>All</ResponsiveTab>
        <ResponsiveTab>Manual</ResponsiveTab>
      </ResponsiveTabHeader>,
    );

    const root = screen.getByTestId("tab-header");
    const tabs = root.querySelector<HTMLElement>("[data-tab-header-tabs]");
    const actions = root.querySelector<HTMLElement>("[data-tab-header-actions]");
    Object.defineProperty(root, "clientWidth", { configurable: true, get: () => 200 });
    Object.defineProperty(tabs, "scrollWidth", { configurable: true, get: () => 300 });
    Object.defineProperty(actions, "offsetWidth", { configurable: true, get: () => 180 });

    act(() => {
      notifyResize([], {} as ResizeObserver);
      vi.advanceTimersByTime(0);
    });
    act(() => vi.advanceTimersByTime(100));

    // No tab overflowed here, so the trigger exists only because the actions
    // did: the button is reachable in the menu rather than dropped on the floor.
    expect(root).toHaveAttribute("data-actions-collapsed", "true");
    expect(screen.getByRole("button", { name: "More tabs" })).toBeInTheDocument();
  });
});
