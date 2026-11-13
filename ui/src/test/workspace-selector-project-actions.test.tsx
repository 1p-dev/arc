/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  project: {
    enabled: true,
    allProjects: false,
    ready: true,
    selectedProjectId: "project-a",
    lastProjectId: "project-a",
    scopeProjectId: "project-a" as string | undefined,
    requireProjectId: vi.fn<() => string | null>(),
  },
  api: {
    createNamedWorkspace: vi.fn(),
    disconnectRemote: vi.fn(),
    getNamedWorkspace: vi.fn(),
    listNamedWorkspaces: vi.fn(),
    listRemotes: vi.fn(),
  },
  fold: {
    getStatus: vi.fn(),
    listProjects: vi.fn(),
  },
  /** Whether every workspace is in the project on screen; false leaves the project with none. */
  inProject: true,
}));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => state.project }));
vi.mock("@/contexts/HeaderSearchContext", () => ({ useHeaderSearch: () => ({ query: "" }) }));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => state.api }));
vi.mock("@/gateway/foldApi", () => ({ useFoldApi: () => state.fold }));
vi.mock("@/gateway/hooks", () => ({ useGatewayStatus: () => ({ status: "connected" }) }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: vi.fn() }));
vi.mock("@/hooks/useInfiniteSentinel", () => ({ useInfiniteSentinel: vi.fn() }));
vi.mock("@/hooks/useProjectLinks", () => ({
  isEntityInProject: () => state.inProject,
  useProjectLinksState: () => ({ membership: null, ready: state.project.ready }),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({ data: { agents: [] }, loading: false, error: null }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ activeDefinition: { prompts: [] }, openWithPrompt: vi.fn() }),
}));
vi.mock("@/components/ConnectStorageButton", () => ({ default: () => null }));
vi.mock("@/components/ProjectScopedEmptyState", () => ({
  EMPTY_STATE_BUTTON_SIZE: "lg",
  ProjectScopedEmptyState: ({ actions }: { actions: ReactNode }) => <div data-testid="project-empty-state">{actions}</div>,
}));
vi.mock("@/components/RowActionsMenu", () => ({
  RowActionsContextMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { TooltipProvider } from "@/components/ui/tooltip";
import WorkspaceSelector from "@/pages/WorkspaceSelector";
import { CreateWorkspaceDialog } from "@/pages/Workspaces";

const REMOTE = {
  id: "remote-1",
  remoteName: "drive",
  provider: "gdrive" as const,
  createdAt: "2026-08-19T00:00:00.000Z",
};

const WORKSPACE = {
  id: "workspace-1",
  name: "Workspace",
  description: null,
  isDefault: true,
  isManual: false,
  isPinned: false,
  agentId: null,
  foldProjectId: null,
  globalAccess: false,
  updatedAt: "2026-08-19T00:00:00.000Z",
};

function PageTree({ entry = "/workspaces" }: { entry?: string }) {
  return (
    <MemoryRouter initialEntries={[entry]}>
      <TooltipProvider delayDuration={0}>
        <WorkspaceSelector />
      </TooltipProvider>
    </MemoryRouter>
  );
}

async function openDisconnect(): Promise<HTMLButtonElement> {
  fireEvent.click(await screen.findByRole("button", { name: "Google Drive" }));
  return screen.findByRole("button", { name: "Disconnect" });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.project.enabled = true;
  state.project.allProjects = false;
  state.project.ready = true;
  state.project.selectedProjectId = "project-a";
  state.project.lastProjectId = "project-a";
  state.project.scopeProjectId = "project-a";
  state.inProject = true;
  state.project.requireProjectId.mockImplementation(() =>
    state.project.enabled && state.project.ready && !state.project.allProjects
      ? state.project.scopeProjectId ?? null
      : null,
  );
  state.api.disconnectRemote.mockResolvedValue(undefined);
  state.api.createNamedWorkspace.mockResolvedValue(WORKSPACE);
  state.api.getNamedWorkspace.mockResolvedValue(null);
  state.api.listNamedWorkspaces.mockResolvedValue([WORKSPACE]);
  state.api.listRemotes.mockResolvedValue([REMOTE]);
  state.fold.getStatus.mockResolvedValue({ configured: false });
  state.fold.listProjects.mockResolvedValue({ projects: [] });
  vi.spyOn(window, "confirm").mockReturnValue(true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("WorkspaceSelector connected-storage project guard", () => {
  it("uses concrete, All, and legacy-global remote read scopes", async () => {
    const view = render(<PageTree />);
    await waitFor(() => expect(state.api.listRemotes).toHaveBeenCalledWith(undefined, "project-a"));

    state.project.allProjects = true;
    state.project.scopeProjectId = undefined;
    view.rerender(<PageTree />);
    await waitFor(() => expect(state.api.listRemotes).toHaveBeenCalledWith(undefined, undefined));

    const globalReadCount = state.api.listRemotes.mock.calls.filter(([, projectId]) => projectId === undefined).length;
    state.project.enabled = false;
    state.project.allProjects = false;
    view.rerender(<PageTree />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Google Drive" })).toBeInTheDocument());
    expect(state.api.listRemotes.mock.calls.filter(([, projectId]) => projectId === undefined)).toHaveLength(globalReadCount);
  });

  it("hides cached workspace data and makes no read request while unresolved", async () => {
    const view = render(<PageTree />);
    expect(await screen.findByRole("button", { name: "Google Drive" })).toBeInTheDocument();
    state.api.listNamedWorkspaces.mockClear();
    state.api.listRemotes.mockClear();

    state.project.ready = false;
    state.project.scopeProjectId = undefined;
    view.rerender(<PageTree />);

    expect(screen.queryByRole("button", { name: "Google Drive" })).not.toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.api.listNamedWorkspaces).not.toHaveBeenCalled();
    expect(state.api.listRemotes).not.toHaveBeenCalled();
  });

  it("never paints the previous project's remote or empty-result chrome while the next scope fails", async () => {
    const view = render(<PageTree />);
    expect(await screen.findByRole("button", { name: "Google Drive" })).toBeInTheDocument();

    let rejectProjectB!: (reason: Error) => void;
    state.api.listRemotes.mockImplementation((_workspaceId: string | undefined, projectId: string | undefined) => {
      if (projectId === "project-b") {
        return new Promise((_resolve, reject) => { rejectProjectB = reject; });
      }
      return Promise.resolve([REMOTE]);
    });
    state.project.scopeProjectId = "project-b";
    state.project.lastProjectId = "project-b";
    state.project.selectedProjectId = "project-b";
    view.rerender(<PageTree />);

    expect(screen.queryByRole("button", { name: "Google Drive" })).not.toBeInTheDocument();
    expect(screen.queryByText("No cloud drives connected")).not.toBeInTheDocument();
    expect(screen.queryByText("No workspaces match your filters.")).not.toBeInTheDocument();
    await waitFor(() => expect(state.api.listRemotes).toHaveBeenCalledWith(undefined, "project-b"));

    await act(async () => { rejectProjectB(new Error("project-b remotes failed")); });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Google Drive" })).not.toBeInTheDocument());
  });

  it("leads the filter strip with Back to Workspaces on a filter route only", async () => {
    render(<PageTree entry="/workspaces/manual" />);
    const back = await screen.findByRole("button", { name: "Back to Workspaces" });
    expect(back.closest("[data-tab-header-leading]")).not.toBeNull();

    fireEvent.click(back);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Back to Workspaces" })).not.toBeInTheDocument();
    });
  });

  it("disables disconnect in All projects with the general action reason", async () => {
    state.project.allProjects = true;
    state.project.scopeProjectId = undefined;
    render(<PageTree />);

    const disconnect = await openDisconnect();
    expect(disconnect).toBeDisabled();
    fireEvent.focus(disconnect.parentElement!);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Pick a single project first");
    fireEvent.click(disconnect);
    expect(state.api.disconnectRemote).not.toHaveBeenCalled();
    expect(window.confirm).not.toHaveBeenCalled();
  });

  it("closes the write seam synchronously when concrete scope becomes unresolved", async () => {
    const view = render(<PageTree />);
    expect(await openDisconnect()).toBeEnabled();

    state.project.ready = false;
    state.project.scopeProjectId = undefined;
    view.rerender(<PageTree />);

    expect(screen.queryByRole("button", { name: "Disconnect" })).not.toBeInTheDocument();
    expect(state.api.disconnectRemote).not.toHaveBeenCalled();
    expect(window.confirm).not.toHaveBeenCalled();
  });

  it.each([
    ["concrete", true, "project-a"],
    ["legacy", false, "legacy-project"],
  ] as const)("disconnects with the explicit %s project id", async (_label, enabled, projectId) => {
    state.project.enabled = enabled;
    state.project.lastProjectId = projectId;
    state.project.selectedProjectId = projectId;
    state.project.scopeProjectId = enabled ? projectId : undefined;
    render(<PageTree />);

    fireEvent.click(await openDisconnect());

    await waitFor(() => expect(state.api.disconnectRemote).toHaveBeenCalledWith(
      undefined,
      REMOTE.id,
      true,
      projectId,
    ));
  });
});

describe("WorkspaceSelector New workspace beside an empty state", () => {
  // Hidden ones count too: the strip's actions stay in the page, unseen, when they collapse.
  const newWorkspaceButtons = () => screen.getAllByRole("button", { name: "New workspace", hidden: true });

  it("shows one New workspace in a project with none, the empty state's, and the strip's returns with workspaces", async () => {
    // A page showed the strip's New workspace and the empty state's at once (roll 33).
    state.inProject = false;
    const empty = render(<PageTree />);
    const row = await screen.findByTestId("project-empty-state");
    expect(newWorkspaceButtons()).toHaveLength(1);
    expect(row).toContainElement(newWorkspaceButtons()[0]!);
    empty.unmount();

    state.inProject = true;
    render(<PageTree />);
    await screen.findByTitle("Workspace");
    expect(screen.queryByTestId("project-empty-state")).not.toBeInTheDocument();
    expect(newWorkspaceButtons()).toHaveLength(1);
  });
});

describe("legacy Workspaces create dialog project guard", () => {
  function renderDialog() {
    return render(
      <TooltipProvider delayDuration={0}>
        <CreateWorkspaceDialog
          open
          onOpenChange={vi.fn()}
          onCreated={vi.fn()}
          existingNames={[]}
        />
      </TooltipProvider>,
    );
  }

  it.each([
    ["All projects", true, true],
    ["unresolved", false, false],
  ] as const)("makes %s a hard no-RPC state", async (_label, ready, allProjects) => {
    state.project.ready = ready;
    state.project.allProjects = allProjects;
    state.project.scopeProjectId = undefined;
    state.project.requireProjectId.mockReturnValue(null);
    renderDialog();

    fireEvent.change(screen.getByPlaceholderText("e.g. Client Work, Research"), {
      target: { value: "Blocked workspace" },
    });
    const create = screen.getByRole("button", { name: "Create" });
    expect(create).toBeDisabled();
    fireEvent.click(create);
    expect(state.api.createNamedWorkspace).not.toHaveBeenCalled();

    if (allProjects) {
      fireEvent.focus(create.parentElement!);
      expect(await screen.findByRole("tooltip")).toHaveTextContent("Choose a project to create one");
    }
  });

  it.each([
    ["concrete", true, "project-a"],
    ["Projects-disabled", false, "legacy-project"],
  ] as const)("creates with the explicit %s project id", async (_label, enabled, projectId) => {
    state.project.enabled = enabled;
    state.project.ready = true;
    state.project.allProjects = false;
    state.project.lastProjectId = projectId;
    state.project.scopeProjectId = enabled ? projectId : undefined;
    state.project.requireProjectId.mockReturnValue(enabled ? projectId : null);
    renderDialog();

    fireEvent.change(screen.getByPlaceholderText("e.g. Client Work, Research"), {
      target: { value: "Scoped workspace" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(state.api.createNamedWorkspace).toHaveBeenCalledWith(
      "Scoped workspace",
      undefined,
      [projectId],
    ));
  });
});
