/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  enabled: true,
  selectedProjectId: "project-a",
  setSelectedProjectId: vi.fn(),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => state,
}));

import { useProjectAwareNavigate } from "@/hooks/useProjectAwareNavigate";

function Harness() {
  const navigateInProject = useProjectAwareNavigate();
  const location = useLocation();
  return (
    <>
      <button onClick={() => navigateInProject("/jobs/job-1", "project-b")}>Open job</button>
      <button onClick={() => navigateInProject("/activity")}>Open activity</button>
      <output aria-label="Location">{location.pathname}</output>
    </>
  );
}

describe("project-aware navigation", () => {
  it("selects a notification's project before navigating", () => {
    state.setSelectedProjectId.mockClear();
    render(
      <MemoryRouter>
        <Harness />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open job" }));

    expect(state.setSelectedProjectId).toHaveBeenCalledWith("project-b");
    expect(screen.getByLabelText("Location")).toHaveTextContent("/jobs/job-1");
  });

  it("does not switch projects when the destination has no project identity", () => {
    state.setSelectedProjectId.mockClear();
    render(
      <MemoryRouter>
        <Harness />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open activity" }));

    expect(state.setSelectedProjectId).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Location")).toHaveTextContent("/activity");
  });
});
