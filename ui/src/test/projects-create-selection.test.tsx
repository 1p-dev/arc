/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const project = {
  id: "project-1",
  name: "Current Project",
  description: null,
  createdAt: "2026-07-12T00:00:00.000Z",
  updatedAt: "2026-07-12T00:00:00.000Z",
  counts: {
    agent: 0,
    workspace: 0,
    memory: 0,
    job: 0,
    flow: 0,
    scheduled_task: 0,
    contact_list: 0,
  },
};

const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  selectProject: vi.fn(),
  createProject: vi.fn(),
  refreshProjects: vi.fn(),
  setProjectPinned: vi.fn(),
  projects: [] as Array<Record<string, unknown>>,
  pinnedProjectIds: new Set<string>(),
  gateway: { status: "connected" },
}));

vi.mock("react-router-dom", async () => {
  const actual =
    await vi.importActual<typeof import("react-router-dom")>(
      "react-router-dom",
    );
  return { ...actual, useNavigate: () => state.navigate };
});
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    projects: state.projects,
    selectedProject: project,
    selectedProjectId: project.id,
    pinnedProjectIds: state.pinnedProjectIds,
    canPinProjects: true,
    setProjectPinned: state.setProjectPinned,
    setSelectedProjectId: state.selectProject,
  }),
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@/monitors/instances", () => ({
  projectsMonitor: { refresh: state.refreshProjects },
}));
vi.mock("@/monitors/projects", async () => {
  const actual = await vi.importActual<typeof import("@/monitors/projects")>(
    "@/monitors/projects",
  );
  return { ...actual, createProject: state.createProject };
});

import { ProjectSelector } from "@/components/ProjectSelector";

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  state.createProject.mockResolvedValue({
    ...project,
    id: "project-new",
    name: "Launch",
  });
  state.refreshProjects.mockResolvedValue(undefined);
  state.projects = [project];
  state.pinnedProjectIds = new Set();
});

describe("Project selector actions", () => {
  it("creates, selects and opens a project from the selector footer", async () => {
    render(
      <MemoryRouter>
        <ProjectSelector />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId("project-selector-trigger"));
    const createButton = await screen.findByRole("button", {
      name: "Create Project",
    });
    expect(
      screen.getByRole("button", { name: "Manage Project" }),
    ).toBeInTheDocument();
    fireEvent.click(createButton);

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Launch" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create Project" }));

    await waitFor(() =>
      expect(state.createProject).toHaveBeenCalledWith(state.gateway, {
        name: "Launch",
        description: undefined,
      }),
    );
    expect(state.refreshProjects).toHaveBeenCalledOnce();
    expect(state.selectProject).toHaveBeenCalledWith("project-new");
    expect(state.navigate).toHaveBeenCalledWith("/project");
  });

  it("selects a row before opening it for management", async () => {
    const secondProject = {
      ...project,
      id: "project-2",
      name: "Second Project",
    };
    state.projects = [project, secondProject];
    render(
      <MemoryRouter>
        <ProjectSelector />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId("project-selector-trigger"));
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit Second Project" }),
    );

    expect(state.selectProject).toHaveBeenCalledWith(secondProject.id);
    expect(state.navigate).toHaveBeenCalledWith("/project");
  });

  it("prevents creating a project with a duplicate title", async () => {
    render(
      <MemoryRouter>
        <ProjectSelector />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId("project-selector-trigger"));
    fireEvent.click(
      await screen.findByRole("button", { name: "Create Project" }),
    );
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: " current project " },
    });

    expect(
      screen.getByText("A project with this name already exists."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create Project" })).toBeDisabled();
    expect(state.createProject).not.toHaveBeenCalled();
  });
});
