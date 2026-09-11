/** @vitest-environment jsdom */

// The compact presentation hosts the real chat page with none of the app
// shell around it: a native Easy Rider window or the extension side panel
// brings its own chrome (planning/easy-rider/INTEGRATION.md).

import { cleanup, render } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import CompactLayout from "@/components/CompactLayout";
import { PresentationProvider, usePresentation } from "@/contexts/PresentationContext";

afterEach(() => {
  cleanup();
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

  it("hands the page the surface and environment from the URL", () => {
    const { getByTestId } = renderCompact(
      "/chat/agent/main/aa/1f2e?presentation=compact&surface=rider-desktop&os=Windows&osVersion=11&device=host.example.com",
    );
    expect(JSON.parse(getByTestId("presentation").textContent ?? "{}")).toEqual({
      compact: true,
      sidebar: false,
      viewer: false,
      surface: "rider-desktop",
      env: { os: "Windows", osVersion: "11", device: "host.example.com" },
    });
  });
});
