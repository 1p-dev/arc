/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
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
// What each live observer watches, so a test can resize one element and see
// only the observers a browser would call: an element nobody observes stays
// silent, as it does in a browser.
const observedTargets = new Map<ResizeObserverCallback, Set<Element>>();
const resizeOf = (target: Element) => {
  for (const [callback, targets] of [...observedTargets]) {
    if (targets.has(target)) callback([], {} as ResizeObserver);
  }
};

class ResizeObserverMock {
  private readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    observerCallbacks.push(callback);
    observedTargets.set(callback, new Set());
  }

  observe(target: Element) {
    observedTargets.get(this.callback)?.add(target);
  }
  unobserve(target: Element) {
    observedTargets.get(this.callback)?.delete(target);
  }
  disconnect() {
    observerCallbacks = observerCallbacks.filter((entry) => entry !== this.callback);
    observedTargets.delete(this.callback);
  }
}

describe("ResponsiveTabHeader", () => {
  beforeEach(() => {
    observerCallbacks = [];
    observedTargets.clear();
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
    // (private-repo/1p/plans/ui-shell/, B1); it is measured with the actions so the tabs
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

  // A tab picked from the menu, or one the agent reopened beside the chat, used to stay in the menu while it was the
  // tab on screen. It takes the strip's last place instead (operator, 2026-11-09).
  it("keeps the active tab in the strip, in place of the last tab that would have fitted", () => {
    const names = ["Alpha", "Beta", "Gamma", "Delta", "Echo"];
    const header = (active: string) => (
      <ResponsiveTabHeader data-testid="tab-header" overflowLabel="More tabs">
        {names.map((name) => (
          <ResponsiveTab key={name} active={name === active}>{name}</ResponsiveTab>
        ))}
      </ResponsiveTabHeader>
    );
    const { rerender } = render(header("Delta"));
    const root = screen.getByTestId("tab-header");
    const measureRow = root.querySelector<HTMLElement>("[aria-hidden='true']")!;
    for (const child of Array.from(measureRow.children)) {
      Object.defineProperty(child, "offsetWidth", { configurable: true, get: () => 100 });
    }
    Object.defineProperty(root, "clientWidth", { configurable: true, get: () => 260 });
    const strip = () => Array.from(root.querySelectorAll("[data-tab-header-tabs] > button")).map((b) => b.textContent);
    const menu = () => {
      act(() => fireEvent.click(screen.getByRole("button", { name: "More tabs" })));
      const items = Array.from(document.querySelectorAll("[data-tab-header-overflow-tabs] > button")).map((b) => b.textContent);
      act(() => fireEvent.click(screen.getByRole("button", { name: "More tabs" })));
      return items;
    };

    act(() => {
      notifyResize([], {} as ResizeObserver);
      vi.advanceTimersByTime(0);
    });
    // Two 100px tabs fit beside the 44px trigger in 260px. Delta, fourth, keeps its room first, so Alpha stands
    // with it and Beta joins the menu; the strip and the menu keep the tabs' own order.
    expect(strip()).toEqual(["Alpha", "Delta"]);
    expect(menu()).toEqual(["Beta", "Gamma", "Echo"]);

    // A tab that fits where it is changes nothing, and moving to another refolds without any resize.
    rerender(header("Beta"));
    expect(strip()).toEqual(["Alpha", "Beta"]);
    expect(menu()).toEqual(["Gamma", "Delta", "Echo"]);
    rerender(header("Echo"));
    expect(strip()).toEqual(["Alpha", "Echo"]);
  });

  it("folds as before when no tab says it is active", () => {
    render(
      <ResponsiveTabHeader data-testid="tab-header" overflowLabel="More tabs">
        <ResponsiveTab>Alpha</ResponsiveTab>
        <ResponsiveTab>Beta</ResponsiveTab>
        <ResponsiveTab>Gamma</ResponsiveTab>
      </ResponsiveTabHeader>,
    );
    const root = screen.getByTestId("tab-header");
    const measureRow = root.querySelector<HTMLElement>("[aria-hidden='true']")!;
    for (const child of Array.from(measureRow.children)) {
      Object.defineProperty(child, "offsetWidth", { configurable: true, get: () => 100 });
    }
    Object.defineProperty(root, "clientWidth", { configurable: true, get: () => 160 });
    act(() => {
      notifyResize([], {} as ResizeObserver);
      vi.advanceTimersByTime(0);
    });
    // Not even one tab fits beside the trigger, and the first still stands rather than a bare trigger.
    expect(Array.from(root.querySelectorAll("[data-tab-header-tabs] > button")).map((b) => b.textContent)).toEqual(["Alpha"]);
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

  // Paging a file tab beside the chat renames the tab and remounts its controls, and the strip itself never changes
  // size: the titles spilled under the icons until the window moved (operator, 2026-10-26).
  it("refolds when a tab's title or the controls' width changes, without a resize of the strip", () => {
    const header = (title: string) => (
      <ResponsiveTabHeader
        data-testid="tab-header"
        overflowLabel="More tabs"
        persistentActions={<button type="button">Full screen</button>}
      >
        <ResponsiveTab key="a" active>{title}</ResponsiveTab>
        <ResponsiveTab key="b">notes.md</ResponsiveTab>
        <ResponsiveTab key="c">budget.xlsx</ResponsiveTab>
      </ResponsiveTabHeader>
    );
    const { rerender } = render(header("a.pdf"));
    const root = screen.getByTestId("tab-header");
    const measureRow = root.querySelector<HTMLElement>("[aria-hidden='true']")!;
    const controls = root.querySelector<HTMLElement>("[data-tab-header-persistent-actions]")!;
    const strip = () => root.querySelector<HTMLElement>("[data-tab-header-tabs]")!.textContent;
    const widthOf = (element: Element, width: number) =>
      Object.defineProperty(element, "offsetWidth", { configurable: true, get: () => width });

    // 400px of strip, 80px of controls: three 100px tabs fit in the 320px left.
    Object.defineProperty(root, "clientWidth", { configurable: true, get: () => 400 });
    for (const tab of Array.from(measureRow.children)) widthOf(tab, 100);
    widthOf(controls, 80);
    act(() => resizeOf(root));
    expect(strip()).toContain("budget.xlsx");
    expect(screen.queryByRole("button", { name: "More tabs" })).not.toBeInTheDocument();

    // The controls come back wider after a step (160px): 240px is left, so the last two tabs fold into the menu.
    widthOf(controls, 160);
    act(() => resizeOf(controls));
    expect(strip()).toContain("a.pdf");
    expect(strip()).not.toContain("notes.md");
    expect(screen.getByRole("button", { name: "More tabs" })).toBeInTheDocument();

    // The controls narrow again, and the step renames the first tab to a wider title: 220px of tabs against 320px.
    widthOf(controls, 80);
    act(() => resizeOf(controls));
    expect(strip()).toContain("budget.xlsx");
    rerender(header("invoice-2026-quarterly-summary.pdf"));
    widthOf(measureRow.children[0], 220);
    act(() => resizeOf(measureRow));
    expect(strip()).toContain("invoice-2026-quarterly-summary.pdf");
    expect(strip()).not.toContain("budget.xlsx");
    expect(screen.getByRole("button", { name: "More tabs" })).toBeInTheDocument();
  });

  it("shows newly appended tabs when the strip has no laid-out width yet (e.g. jsdom)", () => {
    const stripFor = (labels: string[]) => (
      <ResponsiveTabHeader data-testid="tab-header" overflowLabel="More tabs">
        {labels.map((label, index) => (
          <ResponsiveTab key={label} active={index === 0}>{label}</ResponsiveTab>
        ))}
      </ResponsiveTabHeader>
    );
    const { rerender } = render(stripFor(["Dashboard", "Activity"]));
    const visibleLabels = () =>
      Array.from(screen.getByTestId("tab-header").querySelectorAll("[data-tab-header-tabs] > button")).map((b) => b.textContent);
    expect(visibleLabels()).toEqual(["Dashboard", "Activity"]);

    rerender(stripFor(["Dashboard", "Activity", "Organization", "Tasks", "Decisions"]));
    expect(visibleLabels()).toEqual(["Dashboard", "Activity", "Organization", "Tasks", "Decisions"]);
    expect(screen.queryByRole("button", { name: "More tabs" })).not.toBeInTheDocument();
  });
});
