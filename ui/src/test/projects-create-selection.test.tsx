/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  selectProject: vi.fn(),
  createProject: vi.fn(),
  refreshProjects: vi.fn(),
  gateway: { status: "connected" },
}));

vi.mock("react-router-dom", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    ...actual,
    useNavigate: () => state.navigate,
    useParams: () => ({}),
  };
});

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    projects: [],
    loading: false,
    setSelectedProjectId: state.selectProject,
  }),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@/monitors/instances", () => ({
  projectsMonitor: { refresh: state.refreshProjects },
}));
vi.mock("@/monitors/projects", () => ({
  DEFAULT_PROJECT_ID: "00000000-0000-0000-0000-000000000000",
  createProject: state.createProject,
  deleteProject: vi.fn(),
  linkEntity: vi.fn(),
  listProjectLinks: vi.fn(),
  reconcileProjectEntities: vi.fn(),
  unlinkEntity: vi.fn(),
  updateProject: vi.fn(),
}));

import Projects from "@/pages/Projects";

beforeEach(() => {
  state.navigate.mockReset();
  state.selectProject.mockReset();
  state.createProject.mockReset().mockResolvedValue({
    id: "project-new",
    name: "Launch",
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
  });
  state.refreshProjects.mockReset().mockResolvedValue(undefined);
});

describe("Projects creation", () => {
  it("selects and opens a newly created project", async () => {
    render(<Projects />);

    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Launch" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(state.createProject).toHaveBeenCalledWith(
      state.gateway,
      { name: "Launch", description: undefined },
    ));
    await waitFor(() => expect(state.selectProject).toHaveBeenCalledWith("project-new"));
    expect(state.navigate).toHaveBeenCalledWith("/projects/project-new");
    expect(state.refreshProjects).toHaveBeenCalledOnce();
  });
});
