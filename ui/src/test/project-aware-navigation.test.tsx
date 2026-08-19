/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  enabled: true,
  allProjects: false,
  scopeProjectId: "project-a" as string | undefined,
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
      <button onClick={() => navigateInProject("/chat/agent/main/aa/session-a", "project-a")}>
        Open current-project chat
      </button>
      <button onClick={() => navigateInProject("/chat/agent/main/aa/session-b", "project-b")}>
        Open other-project chat
      </button>
      <button onClick={() => navigateInProject("/chat/worker", "project-b")}>
        Start other-project chat
      </button>
      <output aria-label="Location">{location.pathname}</output>
    </>
  );
}

describe("project-aware navigation", () => {
  it("selects a notification's project before navigating", () => {
    state.allProjects = false;
    state.scopeProjectId = "project-a";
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
    state.allProjects = false;
    state.scopeProjectId = "project-a";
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

  it.each([
    ["current-project", "Open current-project chat", "/chat/agent/main/aa/session-a"],
    ["other-project", "Open other-project chat", "/chat/agent/main/aa/session-b"],
  ])("preserves All projects for an existing %s session destination", (_label, button, path) => {
    state.allProjects = true;
    state.scopeProjectId = undefined;
    state.setSelectedProjectId.mockClear();
    render(
      <MemoryRouter>
        <Harness />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: button }));

    expect(state.setSelectedProjectId).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Location")).toHaveTextContent(path);
  });

  it("retains concrete-project adoption for a blank agent chat destination", () => {
    state.allProjects = true;
    state.scopeProjectId = undefined;
    state.setSelectedProjectId.mockClear();
    render(
      <MemoryRouter>
        <Harness />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Start other-project chat" }));

    expect(state.setSelectedProjectId).toHaveBeenCalledWith("project-b");
    expect(screen.getByLabelText("Location")).toHaveTextContent("/chat/worker");
  });
});
