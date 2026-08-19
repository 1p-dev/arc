/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { FolderOpen } from "lucide-react";
import { MemoryRouter } from "react-router-dom";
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

  it("preserves the concrete legacy empty state when Projects is unavailable", () => {
    state.project.enabled = false;
    render(<MemoryRouter><ProjectScopedEmptyState noun="workspaces" icon={FolderOpen} /></MemoryRouter>);

    expect(screen.getByText("No workspaces in this project")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add…" })).toBeEnabled();
  });
});
