/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: { status: "connected", request: vi.fn(), on: vi.fn(() => () => {}) },
  linkEntity: vi.fn(),
  unlinkEntity: vi.fn(),
  listProjectLinks: vi.fn(),
  updateProject: vi.fn(),
  refreshProjects: vi.fn(),
  listNamedWorkspaces: vi.fn(),
  listSessionIndex: vi.fn(),
  jobs: Array.from({ length: 45 }, (_, index) => ({
    id: `job-${index + 1}`,
    title: `Job ${String(index + 1).padStart(2, "0")}`,
  })),
  agents: [{ id: "writer", name: "Writer" }],
  memories: [{ slug: "research", title: "Research" }],
  emptyItems: [],
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: vi.fn(),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => ({
    listNamedWorkspaces: state.listNamedWorkspaces,
    listSessionIndex: state.listSessionIndex,
  }),
  useJobList: () => ({ jobs: state.jobs }),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => state.agents,
  useMemorySystemList: () => state.memories,
}));
vi.mock("@/hooks/useCronJobs", () => ({
  useCronJobs: () => ({ jobs: state.emptyItems }),
}));
vi.mock("@/hooks/useFlows", () => ({
  useFlows: () => ({ flows: state.emptyItems }),
}));
vi.mock("@/monitors/instances", () => ({
  projectsMonitor: { refresh: state.refreshProjects },
}));
vi.mock("@/monitors/projects", async () => {
  const actual = await vi.importActual<typeof import("@/monitors/projects")>(
    "@/monitors/projects",
  );
  return {
    ...actual,
    linkEntity: state.linkEntity,
    unlinkEntity: state.unlinkEntity,
    listProjectLinks: state.listProjectLinks,
    reconcileProjectEntities: vi.fn().mockResolvedValue(undefined),
    updateProject: state.updateProject,
  };
});

import { ProjectDashboard } from "@/pages/projects/ProjectDashboard";

const project = {
  id: "project-1",
  name: "Client Launch",
  description: "Launch work",
  createdAt: "2026-07-11T00:00:00.000Z",
  updatedAt: "2026-07-12T00:00:00.000Z",
  counts: {
    agent: 1,
    workspace: 2,
    memory: 1,
    job: 45,
    flow: 3,
    scheduled_task: 4,
    contact_list: 2,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "0px";
      thresholds = [0];
    },
  );
  state.gateway.request.mockResolvedValue({ ok: true, payload: { lists: [] } });
  state.gateway.on.mockReturnValue(() => {});
  state.listProjectLinks.mockResolvedValue([
    { projectId: project.id, entityType: "job", entityId: "job-1" },
  ]);
  state.listNamedWorkspaces.mockResolvedValue([
    { id: "workspace-1", name: "Launch assets" },
    { id: "workspace-2", name: "Launch operations" },
  ]);
  state.listSessionIndex.mockResolvedValue({
    total: 12,
    sessions: [
      {
        sessionKey: "agent:main:aa:chat-1",
        agentId: "main",
        title: "Latest planning chat",
        lastTextAt: "2026-07-12T07:00:00.000Z",
        updatedAt: "2026-07-12T07:00:00.000Z",
        messageCount: 8,
      },
    ],
  });
  state.linkEntity.mockResolvedValue(undefined);
  state.unlinkEntity.mockResolvedValue(undefined);
  state.refreshProjects.mockResolvedValue(undefined);
  state.updateProject.mockResolvedValue(project);
});

function LocationProbe() {
  const location = useLocation();
  return (
    <output aria-label="Current project route">{location.pathname}</output>
  );
}

function renderDashboard(path = "/projects/overview") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="/projects/*"
          element={
            <>
              <ProjectDashboard project={project} />
              <LocationProbe />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe("ProjectDashboard", () => {
  it("shows project metrics and recent chats before management controls", async () => {
    renderDashboard();

    expect(
      screen.getByRole("heading", { name: "Client Launch" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("Latest planning chat")).toBeInTheDocument();
    expect(screen.getAllByText("12").length).toBeGreaterThan(0);
    expect(screen.getByText("Recent chats")).toBeInTheDocument();
    expect(
      screen.queryByPlaceholderText("Search jobs..."),
    ).not.toBeInTheDocument();
  });

  it("gives dashboard and membership tabs canonical routes", async () => {
    renderDashboard();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Edit" }), {
      button: 0,
      ctrlKey: false,
    });
    await waitFor(() =>
      expect(screen.getByLabelText("Current project route")).toHaveTextContent(
        "/projects/edit/agent",
      ),
    );

    fireEvent.mouseDown(await screen.findByRole("tab", { name: /Jobs/i }), {
      button: 0,
      ctrlKey: false,
    });
    await waitFor(() =>
      expect(screen.getByLabelText("Current project route")).toHaveTextContent(
        "/projects/edit/job",
      ),
    );

    fireEvent.mouseDown(screen.getByRole("tab", { name: "Overview" }), {
      button: 0,
      ctrlKey: false,
    });
    await waitFor(() =>
      expect(screen.getByLabelText("Current project route")).toHaveTextContent(
        "/projects/overview",
      ),
    );
  });

  it("infinitely reveals large job lists and bulk-moves selected jobs into the project", async () => {
    renderDashboard("/projects/edit/job");

    expect(
      await screen.findByPlaceholderText("Search jobs..."),
    ).toBeInTheDocument();
    expect(screen.getByText("Job 20")).toBeInTheDocument();
    expect(screen.queryByText("Job 21")).not.toBeInTheDocument();

    const list = screen.getByTestId("project-membership-list");
    expect(list).toHaveClass("scrollbar-none");
    Object.defineProperties(list, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 500 },
      scrollTop: { configurable: true, value: 450 },
    });
    fireEvent.scroll(list);
    await waitFor(() => expect(screen.getByText("Job 21")).toBeInTheDocument());
    expect(screen.getByText("Job 40")).toBeInTheDocument();
    expect(screen.queryByText("Job 41")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Next jobs page" }),
    ).not.toBeInTheDocument();

    const searchInput = screen.getByPlaceholderText("Search jobs...");
    fireEvent.change(searchInput, { target: { value: "Job 45" } });
    expect(await screen.findByText("Job 45")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear jobs search" }));
    expect(searchInput).toHaveValue("");
    expect(searchInput).toHaveFocus();
    fireEvent.scroll(list);
    await waitFor(() => expect(screen.getByText("Job 21")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("checkbox", { name: "Select Job 21" }));
    fireEvent.click(screen.getByRole("button", { name: "Move selected here" }));
    await waitFor(() =>
      expect(state.linkEntity).toHaveBeenCalledWith(
        state.gateway,
        project.id,
        "job",
        "job-21",
      ),
    );
  });
});
