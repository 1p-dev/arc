/** @vitest-environment jsdom */
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

// The side chat open beside a page hides the sidebar to float only, as tabs
// beside a chat do (operator, 2026-10-13); Admin keeps its menu.

const assist = vi.hoisted(() => ({ isOpen: false }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useSiteAssist: () => assist }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

import { SidebarCollapseProvider, useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { SiteAssistSidebarFloat } from "@/site-assist/SiteAssistSidebarFloat";

function Probe() {
  const { overrideHidden } = useSidebarCollapse();
  return <span data-testid="override">{overrideHidden ? "float" : "pinned"}</span>;
}

function shell(path: string) {
  return (
    <MemoryRouter initialEntries={[path]}>
      <SidebarCollapseProvider>
        <SiteAssistSidebarFloat />
        <Probe />
      </SidebarCollapseProvider>
    </MemoryRouter>
  );
}

describe("the side chat and the sidebar", () => {
  it("floats the sidebar while the side chat is open on a page, and gives it back when it closes", () => {
    assist.isOpen = false;
    const view = render(shell("/automations"));
    expect(screen.getByTestId("override").textContent).toBe("pinned");
    assist.isOpen = true;
    act(() => view.rerender(shell("/automations")));
    expect(screen.getByTestId("override").textContent).toBe("float");
    assist.isOpen = false;
    act(() => view.rerender(shell("/automations")));
    expect(screen.getByTestId("override").textContent).toBe("pinned");
  });

  it("leaves Admin's menu alone", () => {
    assist.isOpen = true;
    render(shell("/admin/providers"));
    expect(screen.getByTestId("override").textContent).toBe("pinned");
    assist.isOpen = false;
  });
});
