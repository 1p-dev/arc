/** @vitest-environment jsdom */

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ResponsiveTab,
  ResponsiveTabHeader,
  TabHeaderOverflow,
} from "@/components/ui/responsive-tab-header";

let notifyResize: ResizeObserverCallback;

class ResizeObserverMock {
  constructor(callback: ResizeObserverCallback) {
    notifyResize = callback;
  }

  observe() {}
  unobserve() {}
  disconnect() {}
}

describe("ResponsiveTabHeader", () => {
  beforeEach(() => {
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

  it("can render a tab as a real link", () => {
    render(
      <ResponsiveTabHeader>
        <ResponsiveTab asChild active>
          <a href="/manage/engram" aria-current="page">Overview</a>
        </ResponsiveTab>
      </ResponsiveTabHeader>,
    );

    const tab = screen.getByRole("link", { name: "Overview" });
    expect(tab).toHaveAttribute("href", "/manage/engram");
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
    );
  });
});
