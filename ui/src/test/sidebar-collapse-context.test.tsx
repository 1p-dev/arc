/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_HIDDEN_STORAGE_KEY,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_WIDTH_STORAGE_KEY,
  SidebarCollapseProvider,
  useSidebarCollapse,
} from "@/contexts/SidebarCollapseContext";
import { ADMIN_SIDEBAR_MAX_WIDTH } from "@/contexts/AdminSidebarContext";

function WidthProbe() {
  const { sidebarWidth, setSidebarWidth } = useSidebarCollapse();
  return (
    <button type="button" onClick={() => setSidebarWidth(312)}>
      Width {sidebarWidth}
    </button>
  );
}

describe("SidebarCollapseProvider geometry", () => {
  beforeEach(() => localStorage.clear());

  it("defaults to 320px, the width the chat list's two-line rows are drawn for", () => {
    expect(SIDEBAR_DEFAULT_WIDTH).toBe(320);
    render(
      <SidebarCollapseProvider>
        <WidthProbe />
      </SidebarCollapseProvider>,
    );
    expect(screen.getByRole("button", { name: "Width 320" })).toBeTruthy();
  });

  it("lets a stored width win over the default, and falls back to 320 for one out of range", () => {
    localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, "240");
    const { unmount } = render(
      <SidebarCollapseProvider>
        <WidthProbe />
      </SidebarCollapseProvider>,
    );
    expect(screen.getByRole("button", { name: "Width 240" })).toBeTruthy();
    unmount();

    localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, "900");
    render(
      <SidebarCollapseProvider>
        <WidthProbe />
      </SidebarCollapseProvider>,
    );
    expect(screen.getByRole("button", { name: "Width 320" })).toBeTruthy();
  });

  it("keeps a width up to 420px, and leaves Admin's own menu at 340", () => {
    expect([SIDEBAR_MAX_WIDTH, ADMIN_SIDEBAR_MAX_WIDTH]).toEqual([420, 340]);
    for (const [stored, shown] of [["420", 420], ["421", 320]] as const) {
      localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, stored);
      const { unmount } = render(
        <SidebarCollapseProvider>
          <WidthProbe />
        </SidebarCollapseProvider>,
      );
      expect(screen.getByRole("button", { name: `Width ${shown}` })).toBeTruthy();
      unmount();
    }
  });

  it("exposes the default sidebar width as a shared CSS variable", () => {
    render(
      <SidebarCollapseProvider>
        <WidthProbe />
      </SidebarCollapseProvider>,
    );

    const probe = screen.getByRole("button", {
      name: `Width ${SIDEBAR_DEFAULT_WIDTH}`,
    });
    expect(probe.parentElement).toHaveStyle({
      "--sidebar-user-width": `${SIDEBAR_DEFAULT_WIDTH}px`,
    });
  });

  it("hydrates the operator's persisted width and updates consumers together", () => {
    localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, "286");
    render(
      <SidebarCollapseProvider>
        <WidthProbe />
      </SidebarCollapseProvider>,
    );

    const probe = screen.getByRole("button", { name: "Width 286" });
    expect(probe.parentElement).toHaveStyle({
      "--sidebar-user-width": "286px",
    });

    fireEvent.click(probe);
    expect(
      screen.getByRole("button", { name: "Width 312" }).parentElement,
    ).toHaveStyle({
      "--sidebar-user-width": "312px",
    });
  });
});

function HiddenProbe() {
  const { hidden, setHidden, setRouteHidden, peeking, setPeeking, overrideHidden } =
    useSidebarCollapse();
  return (
    <div>
      <output data-testid="state">
        {`${hidden ? "hidden" : "shown"} ${peeking ? "peeking" : "still"} ${overrideHidden ? "previewed" : "free"}`}
      </output>
      <button type="button" onClick={() => setHidden(true)}>Hide</button>
      <button type="button" onClick={() => setHidden(false)}>Pin</button>
      <button type="button" onClick={() => setHidden((h) => !h)}>Flip</button>
      <button type="button" onClick={() => setRouteHidden(true)}>Page hides</button>
      <button type="button" onClick={() => setRouteHidden(null)}>Page leaves</button>
      <button type="button" onClick={() => setPeeking(true)}>Peek</button>
    </div>
  );
}

const state = () => screen.getByTestId("state").textContent;
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("SidebarCollapseProvider hidden state", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it("hydrates the hidden choice and persists every change under aa:sidebarHidden", () => {
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
    render(
      <SidebarCollapseProvider>
        <HiddenProbe />
      </SidebarCollapseProvider>,
    );
    expect(state()).toBe("hidden still free");

    press("Pin");
    expect(state()).toBe("shown still free");
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("0");

    press("Flip");
    expect(state()).toBe("hidden still free");
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("1");
  });

  it("reads anything but \"1\" as shown", () => {
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "true");
    render(
      <SidebarCollapseProvider>
        <HiddenProbe />
      </SidebarCollapseProvider>,
    );
    expect(state()).toBe("shown still free");
  });

  it("lets a page hide the sidebar without touching the operator's choice", () => {
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "0");
    render(
      <SidebarCollapseProvider>
        <HiddenProbe />
      </SidebarCollapseProvider>,
    );

    press("Page hides");
    expect(state()).toBe("hidden still free");
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("0");

    // While the page has its say, hiding and pinning write that layer.
    press("Pin");
    expect(state()).toBe("shown still free");
    press("Hide");
    expect(state()).toBe("hidden still free");
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("0");

    press("Page leaves");
    expect(state()).toBe("shown still free");
  });

  it("ends a peek in the same commit as a hide or a pin", () => {
    render(
      <SidebarCollapseProvider>
        <HiddenProbe />
      </SidebarCollapseProvider>,
    );

    press("Hide");
    press("Peek");
    expect(state()).toBe("hidden peeking free");

    press("Pin");
    expect(state()).toBe("shown still free");

    press("Hide");
    press("Peek");
    press("Page hides");
    expect(state()).toBe("hidden still free");
  });

  it("keeps the preview override apart from the hidden choice (B10)", () => {
    render(
      <SidebarCollapseProvider>
        <HiddenProbe />
      </SidebarCollapseProvider>,
    );
    expect(state()).toBe("shown still free");
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("0");
  });

  it("works without storage, as a private window or a blocked origin gives it", () => {
    // Only the hidden key is blocked here: the width read predates this and
    // still has no guard of its own.
    const blocked = (key: string) => {
      if (key === SIDEBAR_HIDDEN_STORAGE_KEY) throw new Error("blocked");
    };
    const getItem = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key: string) {
      blocked(key);
      return getItem.call(this, key);
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation((key: string) => blocked(key));

    render(
      <SidebarCollapseProvider>
        <HiddenProbe />
      </SidebarCollapseProvider>,
    );
    expect(state()).toBe("shown still free");

    press("Hide");
    expect(state()).toBe("hidden still free");
  });
});
