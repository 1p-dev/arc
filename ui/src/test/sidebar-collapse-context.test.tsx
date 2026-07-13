/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";

import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_WIDTH_STORAGE_KEY,
  SidebarCollapseProvider,
  useSidebarCollapse,
} from "@/contexts/SidebarCollapseContext";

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
