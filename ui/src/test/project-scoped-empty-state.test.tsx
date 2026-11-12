/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { FolderOpen } from "lucide-react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  project: {
    enabled: true,
    allProjects: true,
    setAllProjects: vi.fn(),
  },
}));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => state.project }));

import { ProjectScopedEmptyState } from "@/components/ProjectScopedEmptyState";

const ROW = <><button type="button">New workspace</button><button type="button">Add existing…</button></>;

beforeEach(() => {
  vi.clearAllMocks();
  state.project.allProjects = true;
  state.project.enabled = true;
});

describe("ProjectScopedEmptyState", () => {
  it("uses across-project copy and offers a concrete-project exit in All projects", () => {
    render(<MemoryRouter><ProjectScopedEmptyState noun="workspaces" icon={FolderOpen} actions={ROW} /></MemoryRouter>);

    expect(screen.getByText("No workspaces across projects")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add existing…" })).not.toBeInTheDocument();
    const choose = screen.getByRole("button", { name: "Choose a project" });
    expect(choose).toHaveClass("h-11", "px-8", "rounded-full");
    fireEvent.click(choose);
    expect(state.project.setAllProjects).toHaveBeenCalledWith(false);
  });

  it("gives the row to the page's own buttons, with no Add... and no Switch to Default Project", () => {
    // Switch to Default Project had nothing to do with the list it sat under, and Add... left for the Project
    // page (operator, 2026-11-12): the page's New, where it has one, then Add existing.
    state.project.allProjects = false;
    render(<MemoryRouter><ProjectScopedEmptyState noun="workspaces" icon={FolderOpen} makes actions={ROW} /></MemoryRouter>);

    expect(screen.getByText("No workspaces in this project")).toBeInTheDocument();
    expect(screen.getByText("Make one, or add existing workspaces to this project.")).toBeInTheDocument();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["New workspace", "Add existing…"]);
    expect(screen.queryByRole("button", { name: /Switch to/ })).not.toBeInTheDocument();
  });

  it("says only Add existing for a page with no New of its own", () => {
    state.project.allProjects = false;
    render(
      <MemoryRouter>
        <ProjectScopedEmptyState noun="jobs" icon={FolderOpen} actions={<button type="button">Add existing…</button>} />
      </MemoryRouter>,
    );
    expect(screen.getByText("Add existing jobs to this project.")).toBeInTheDocument();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Add existing…"]);
  });
});
