/** @vitest-environment jsdom */

// The compact presentation hosts the real chat page with none of the app
// shell around it: a native Sidekick window or the extension side panel
// brings its own chrome (private-repo/1p/plans/sidekick/sections/04-native-integration.md).

import { act, cleanup, render } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import CompactLayout from "@/components/CompactLayout";
import { PresentationProvider, usePresentation } from "@/contexts/PresentationContext";
import { SIDEBAR_HIDDEN_STORAGE_KEY, useSidebarCollapse } from "@/contexts/SidebarCollapseContext";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function PresentationProbe() {
  const presentation = usePresentation();
  return <pre data-testid="presentation">{JSON.stringify(presentation)}</pre>;
}

function renderCompact(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <PresentationProvider>
        <Routes>
          <Route element={<CompactLayout />}>
            <Route path="/chat/*" element={<PresentationProbe />} />
          </Route>
        </Routes>
      </PresentationProvider>
    </MemoryRouter>,
  );
}

describe("CompactLayout", () => {
  it("renders the routed chat page and no shell around it", () => {
    const { container, getByTestId } = renderCompact("/chat/main?presentation=compact");
    expect(getByTestId("presentation")).toBeTruthy();
    // No topbar, no sidebar, no bottom bar: nothing that navigates away.
    expect(container.querySelector("header")).toBeNull();
    expect(container.querySelector("nav")).toBeNull();
    expect(container.querySelector("[data-presentation='compact']")).toBeTruthy();
  });

  it("never reads or writes the main app's hidden sidebar choice", () => {
    // A compact tab shares the app's origin storage. Reading it hid a sidebar
    // compact never renders, and moved the chat's top-left controls to clear
    // an icon that is not there.
    const probe: { current: ReturnType<typeof useSidebarCollapse> | null } = { current: null };
    function CollapseProbe() {
      probe.current = useSidebarCollapse();
      return null;
    }
    for (const stored of ["1", "0"]) {
      localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, stored);
      render(
        <MemoryRouter initialEntries={["/chat/main?presentation=compact"]}>
          <PresentationProvider>
            <Routes>
              <Route element={<CompactLayout />}>
                <Route path="/chat/*" element={<CollapseProbe />} />
              </Route>
            </Routes>
          </PresentationProvider>
        </MemoryRouter>,
      );
      expect(probe.current!.hidden, `stored ${stored}`).toBe(false);
      expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe(stored);
      act(() => probe.current!.setHidden(true));
      expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe(stored);
      cleanup();
    }
  });

  it("hands the page the surface and environment from the URL", () => {
    const { getByTestId } = renderCompact(
      "/chat/agent/main/aa/1f2e?presentation=compact&surface=sidekick-desktop&os=Windows&osVersion=11&device=WORKSTATION-1",
    );
    expect(JSON.parse(getByTestId("presentation").textContent ?? "{}")).toEqual({
      compact: true,
      sidebar: false,
      viewer: false,
      desktop: false,
      surface: "sidekick-desktop",
      env: { os: "Windows", osVersion: "11", device: "WORKSTATION-1" },
    });
  });
});
