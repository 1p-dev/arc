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

  it("sends Add for teams to the project's Teams section", () => {
    state.project.allProjects = false;
    render(
      <MemoryRouter initialEntries={["/manage/teams"]}>
        <Routes>
          <Route path="/manage/teams" element={<ProjectScopedEmptyState noun="teams" icon={FolderOpen} />} />
          <Route path="/project/manage/team" element={<p>Project teams</p>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText("No teams in this project")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add…" }));
    expect(screen.getByText("Project teams")).toBeInTheDocument();
  });

  it("puts a page's own action first, with adding existing ones after it", () => {
    state.project.allProjects = false;
    render(
      <MemoryRouter initialEntries={["/manage/teams"]}>
        <Routes>
          <Route
            path="/manage/teams"
            element={<ProjectScopedEmptyState noun="teams" icon={FolderOpen} action={<button type="button">New team</button>} />}
          />
          <Route path="/project/manage/team" element={<p>Project teams</p>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText("Make one, add existing teams to this project, or switch projects.")).toBeInTheDocument();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["New team", "Add existing…", "Switch to Default Project"]);
    fireEvent.click(screen.getByRole("button", { name: "Add existing…" }));
    expect(screen.getByText("Project teams")).toBeInTheDocument();
  });

  it("preserves the concrete legacy empty state when Projects is unavailable", () => {
    state.project.enabled = false;
    render(<MemoryRouter><ProjectScopedEmptyState noun="workspaces" icon={FolderOpen} /></MemoryRouter>);

    expect(screen.getByText("No workspaces in this project")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add…" })).toBeEnabled();
  });
});
