/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
    disconnectRemote: vi.fn(),
    getNamedWorkspace: vi.fn(),
    listNamedWorkspaces: vi.fn(),
    listRemotes: vi.fn(),
  },
  fold: {
    getStatus: vi.fn(),
    listProjects: vi.fn(),
  },
}));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => state.project }));
vi.mock("@/contexts/HeaderSearchContext", () => ({ useHeaderSearch: () => ({ query: "" }) }));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => state.api }));
vi.mock("@/gateway/foldApi", () => ({ useFoldApi: () => state.fold }));
vi.mock("@/gateway/hooks", () => ({ useGatewayStatus: () => ({ status: "connected" }) }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: vi.fn() }));
vi.mock("@/hooks/useInfiniteSentinel", () => ({ useInfiniteSentinel: vi.fn() }));
vi.mock("@/hooks/useProjectLinks", () => ({
  isEntityInProject: () => true,
  useProjectLinks: () => null,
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
  ProjectScopedEmptyState: () => null,
}));
vi.mock("@/components/RowActionsMenu", () => ({
  RowActionsContextMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { TooltipProvider } from "@/components/ui/tooltip";
import WorkspaceSelector from "@/pages/WorkspaceSelector";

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

function PageTree() {
  return (
    <MemoryRouter initialEntries={["/workspaces"]}>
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
  state.project.requireProjectId.mockImplementation(() =>
    state.project.enabled && state.project.ready && !state.project.allProjects
      ? state.project.scopeProjectId ?? null
      : null,
  );
  state.api.disconnectRemote.mockResolvedValue(undefined);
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

    const disconnect = screen.getByRole("button", { name: "Disconnect" });
    expect(disconnect).toBeDisabled();
    fireEvent.click(disconnect);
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
