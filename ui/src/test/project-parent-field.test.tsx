/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const DEFAULT_ID = "00000000-0000-0000-0000-000000000000";

const state = vi.hoisted(() => ({
  createProjectSetup: vi.fn(),
  updateProject: vi.fn(),
  assignInitialSessionProject: vi.fn(),
  refresh: vi.fn(),
  maxProjectDepth: 3,
  projects: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    projects: state.projects,
    pinnedProjectIds: new Set<string>(),
    maxProjectDepth: state.maxProjectDepth,
    setSelectedProjectId: vi.fn(),
  }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ status: "connected" }) }));
vi.mock("@/monitors/instances", () => ({ projectsMonitor: { refresh: state.refresh } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/monitors/projects", async () => {
  const actual = await vi.importActual<typeof import("@/monitors/projects")>("@/monitors/projects");
  return {
    ...actual,
    createProjectSetup: state.createProjectSetup,
    updateProject: state.updateProject,
    assignInitialSessionProject: state.assignInitialSessionProject,
  };
});

import { CreateProjectDialog } from "@/components/projects/CreateProjectDialog";
import { ProjectOverviewParent } from "@/components/projects/ProjectOverviewParent";
import { projectParentHint } from "@/components/projects/project-parent-hint";

/**
 * The Parent project field (private-repo/1p/plans/projects/sections/07-project-parents.md, U1; the
 * mock's section 3): one field in the New project dialog and on the Overview,
 * offering only parents that keep the tree within its depth.
 */
const project = (id: string, name: string, parentId: string | null = null) => ({
  id,
  name,
  description: null,
  avatar: { kind: "default" as const },
  defaultWorkspaceId: null,
  parentId,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
  counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 },
});

const G1 = project("g1", "Northwind Holding");
const EUROPE = project("europe", "Europe", "g1");
const ACME = project("acme", "Acme Ltd", "europe");
const HOUSE = project("house", "House move");
const DEFAULT = project(DEFAULT_ID, "Default Project");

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
  state.maxProjectDepth = 3;
  state.projects = [DEFAULT, HOUSE, ACME, EUROPE, G1];
  state.createProjectSetup.mockResolvedValue({ project: project("new", "Acme Two", "europe") });
  state.updateProject.mockResolvedValue(ACME);
  state.assignInitialSessionProject.mockResolvedValue(undefined);
  state.refresh.mockResolvedValue(undefined);
});

function offeredParents(): string[] {
  return [...document.querySelectorAll("[data-project-tree-depth]")].map((row) => row.textContent ?? "");
}

describe("the Parent project field", () => {
  it("the New project dialog and Overview send parentId", async () => {
    const dialog = render(
      <MemoryRouter>
        <CreateProjectDialog open onOpenChange={() => undefined} />
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Acme Two" } });
    fireEvent.click(screen.getByRole("button", { name: "Parent project: No parent" }));
    // Only parents within the depth: Acme, at level 3, cannot hold a project, and Default never can.
    expect(offeredParents()).toEqual(["House move", "Northwind Holding", "Europe"]);
    fireEvent.click(screen.getByRole("button", { name: "Europe" }));
    expect(screen.getByText("Optional. Acme Two gets the knowledge Europe and Northwind Holding pass on.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create Project" }));
    await waitFor(() =>
      expect(state.createProjectSetup).toHaveBeenCalledWith(expect.anything(), {
        name: "Acme Two",
        description: undefined,
        parentId: "europe",
      }),
    );
    dialog.unmount();

    render(<ProjectOverviewParent project={EUROPE} />);
    // Europe moves with Acme under it, so only a level-1 project can hold it.
    fireEvent.click(screen.getByRole("button", { name: "Parent project: Northwind Holding" }));
    expect(offeredParents()).toEqual(["House move", "Northwind Holding"]);
    expect(screen.getByText("Optional. Europe gets the knowledge Northwind Holding passes on. Its sub-projects move with it.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "No parent" }));
    await waitFor(() =>
      expect(state.updateProject).toHaveBeenCalledWith(expect.anything(), "europe", { parentId: null }),
    );
    expect(state.refresh).toHaveBeenCalled();
  });

  it("sends no parentId from the New project dialog when none is chosen", async () => {
    render(
      <MemoryRouter>
        <CreateProjectDialog open onOpenChange={() => undefined} />
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Loose" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Project" }));

    await waitFor(() => expect(state.createProjectSetup).toHaveBeenCalled());
    expect(state.createProjectSetup.mock.calls[0][1]).not.toHaveProperty("parentId");
  });

  it("Default Project has no Parent field", () => {
    const { container } = render(<ProjectOverviewParent project={DEFAULT} />);

    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByText("Parent project")).not.toBeInTheDocument();
  });

  it("is absent on a runtime without project parents", () => {
    state.maxProjectDepth = 1;
    const { container } = render(<ProjectOverviewParent project={ACME} />);

    expect(container).toBeEmptyDOMElement();
  });

  it("says what a parent gives, and never promises privacy", () => {
    const hints = [
      projectParentHint({ projectName: "", lineage: [], hasChildren: false }),
      projectParentHint({ projectName: "Acme Ltd", lineage: ["Europe"], hasChildren: false }),
      projectParentHint({ projectName: "Europe", lineage: ["Northwind Holding"], hasChildren: true }),
    ];

    expect(hints).toEqual([
      "Optional. The new project gets the knowledge its parent passes on.",
      "Optional. Acme Ltd gets the knowledge Europe passes on.",
      "Optional. Europe gets the knowledge Northwind Holding passes on. Its sub-projects move with it.",
    ]);
    for (const hint of hints) {
      expect(hint).not.toMatch(/inherited|private|blocked|not shared|separate/i);
    }
  });
});
