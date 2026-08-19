/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  createProjectSetup: vi.fn(),
  assignInitialSessionProject: vi.fn(),
  refreshProjects: vi.fn(),
  setProjectPinned: vi.fn(),
  setAllProjects: vi.fn(),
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
    scope: { kind: "project", projectId: project.id },
    ready: true,
    allProjects: false,
    scopeProjectId: project.id,
    requireProjectId: () => project.id,
    lastProjectId: project.id,
    projects: state.projects,
    selectedProject: project,
    selectedProjectId: project.id,
    pinnedProjectIds: state.pinnedProjectIds,
    canPinProjects: true,
    setProjectPinned: state.setProjectPinned,
    setSelectedProjectId: state.selectProject,
    setAllProjects: state.setAllProjects,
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
  return {
    ...actual,
    assignInitialSessionProject: state.assignInitialSessionProject,
    createProjectSetup: state.createProjectSetup,
  };
});

import { ProjectSelector } from "@/components/ProjectSelector";

afterEach(() => {
  vi.restoreAllMocks();
});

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
  vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue(
    "11111111-1111-4111-8111-111111111111",
  );
  state.createProjectSetup.mockResolvedValue({
    project: {
      ...project,
      id: "project-new",
      name: "Launch",
    },
    defaultWorkspace: {
      id: "workspace-new",
      slug: "launch",
      name: "Launch",
      localPath: "/workspaces/launch",
    },
    created: true,
  });
  state.assignInitialSessionProject.mockResolvedValue(undefined);
  state.refreshProjects.mockResolvedValue(undefined);
  state.projects = [project];
  state.pinnedProjectIds = new Set();
});

describe("Project selector actions", () => {
  it("creates, selects and opens an assigned hidden setup chat", async () => {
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
      expect(state.createProjectSetup).toHaveBeenCalledWith(state.gateway, {
        name: "Launch",
        description: undefined,
      }),
    );
    expect(state.refreshProjects).toHaveBeenCalledOnce();
    expect(state.selectProject).toHaveBeenCalledWith("project-new");
    expect(state.assignInitialSessionProject).toHaveBeenCalledWith(
      state.gateway,
      "agent:main:aa:11111111-1111-4111-8111-111111111111",
      "project-new",
    );
    expect(state.navigate).toHaveBeenCalledWith(
      "/chat/agent/main/aa/11111111-1111-4111-8111-111111111111",
      {
        state: {
          kickoff: {
            text:
              'Load the setup-project skill for Project "Launch" (project-new) and begin the guided setup.',
            hidden: true,
          },
        },
      },
    );
    expect(state.createProjectSetup.mock.invocationCallOrder[0]).toBeLessThan(
      state.refreshProjects.mock.invocationCallOrder[0],
    );
    expect(state.refreshProjects.mock.invocationCallOrder[0]).toBeLessThan(
      state.selectProject.mock.invocationCallOrder[0],
    );
    expect(state.selectProject.mock.invocationCallOrder[0]).toBeLessThan(
      state.assignInitialSessionProject.mock.invocationCallOrder[0],
    );
    expect(
      state.assignInitialSessionProject.mock.invocationCallOrder[0],
    ).toBeLessThan(state.navigate.mock.invocationCallOrder[0]);
  });

  it("does not navigate until the initial Project assignment succeeds", async () => {
    let finishAssignment: (() => void) | undefined;
    state.assignInitialSessionProject.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishAssignment = resolve;
        }),
    );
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
      target: { value: "Launch" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create Project" }));

    await waitFor(() =>
      expect(state.assignInitialSessionProject).toHaveBeenCalledOnce(),
    );
    expect(state.navigate).not.toHaveBeenCalled();
    finishAssignment?.();
    await waitFor(() => expect(state.navigate).toHaveBeenCalledOnce());
  });

  it("does not navigate when setup or initial assignment fails", async () => {
    state.assignInitialSessionProject.mockRejectedValueOnce(
      new Error("assignment failed"),
    );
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
      target: { value: "Launch" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create Project" }));

    await waitFor(() =>
      expect(state.assignInitialSessionProject).toHaveBeenCalledOnce(),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Create Project" })).toBeEnabled(),
    );
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it("does not create or navigate when creation is cancelled", async () => {
    render(
      <MemoryRouter>
        <ProjectSelector />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId("project-selector-trigger"));
    fireEvent.click(
      await screen.findByRole("button", { name: "Create Project" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(state.createProjectSetup).not.toHaveBeenCalled();
    expect(state.assignInitialSessionProject).not.toHaveBeenCalled();
    expect(state.navigate).not.toHaveBeenCalled();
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
    expect(state.createProjectSetup).not.toHaveBeenCalled();
  });
});
