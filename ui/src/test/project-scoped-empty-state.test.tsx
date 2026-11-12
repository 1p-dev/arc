/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { FolderOpen } from "lucide-react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  project: {
    enabled: true,
    allProjects: true,
    lastProjectId: "project-a",
    setAllProjects: vi.fn(),
    setSelectedProjectId: vi.fn(),
  },
}));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => state.project }));

import { ProjectScopedEmptyState } from "@/components/ProjectScopedEmptyState";

beforeEach(() => {
  vi.clearAllMocks();
  state.project.allProjects = true;
  state.project.enabled = true;
  state.project.lastProjectId = "project-a";
});

describe("ProjectScopedEmptyState", () => {
  it("uses across-project copy and offers a concrete-project exit in All projects", () => {
    render(<MemoryRouter><ProjectScopedEmptyState noun="workspaces" icon={FolderOpen} /></MemoryRouter>);

    expect(screen.getByText("No workspaces across projects")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add…" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Choose a project" }));
    expect(state.project.setAllProjects).toHaveBeenCalledWith(false);
  });

  it("restores the concrete-project actions outside All projects", () => {
    state.project.allProjects = false;
    render(<MemoryRouter><ProjectScopedEmptyState noun="workspaces" icon={FolderOpen} /></MemoryRouter>);

    expect(screen.getByText("No workspaces in this project")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add…" })).toBeEnabled();
  });

  it("sends Add for agents to the project's Agents section, beside Switch, both in the row's one size", () => {
    state.project.allProjects = false;
    render(
      <MemoryRouter initialEntries={["/agents"]}>
        <Routes>
          <Route path="/agents" element={<ProjectScopedEmptyState noun="agents" icon={FolderOpen} />} />
          <Route path="/project/agents" element={<p>Project agents</p>} />
        </Routes>
      </MemoryRouter>,
    );
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((button) => button.textContent)).toEqual(["Add…", "Switch to Default Project"]);
    // One size, the Button's own "lg": a "sm" Switch stood shorter than Add... beside it (operator, 2026-11-12).
    for (const button of buttons) expect(button).toHaveClass("h-11", "px-8", "rounded-full");
    fireEvent.click(screen.getByRole("button", { name: "Add…" }));
    expect(screen.getByText("Project agents")).toBeInTheDocument();
  });

  it("gives the row to a page's own actions, with no Add... and no Switch", () => {
    state.project.allProjects = false;
    render(
      <MemoryRouter>
        <ProjectScopedEmptyState
          noun="teams"
          icon={FolderOpen}
          actions={<><button type="button">New team</button><button type="button">Add existing…</button></>}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText("Make one, or add existing teams to this project.")).toBeInTheDocument();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["New team", "Add existing…"]);
  });

  it("preserves the concrete legacy empty state when Projects is unavailable", () => {
    state.project.enabled = false;
    render(<MemoryRouter><ProjectScopedEmptyState noun="workspaces" icon={FolderOpen} /></MemoryRouter>);

    expect(screen.getByText("No workspaces in this project")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add…" })).toBeEnabled();
  });
});
