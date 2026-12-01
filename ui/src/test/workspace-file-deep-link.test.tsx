/** @vitest-environment jsdom */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceDirEntry } from "@/gateway/jobsApi";

const api = vi.hoisted(() => ({
  getNamedWorkspace: vi.fn(),
  listRemotes: vi.fn(),
  listNamedWorkspaceFiles: vi.fn(),
}));

vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => api }));
vi.mock("@/gateway/hooks", () => ({ useGatewayStatus: () => ({ status: "connected" }) }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => undefined }));
vi.mock("@/contexts/HeaderSearchContext", () => ({ useHeaderSearch: () => ({ query: "", setQuery: vi.fn() }) }));
vi.mock("@/contexts/PageSubtitleContext", () => ({ useSetPageSubtitle: () => vi.fn() }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, ready: true, scopeProjectId: null, lastProjectId: null }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinitions: () => undefined,
  useOptionalSiteAssist: () => null,
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => children,
  ResizablePanel: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("react-resizable-panels", () => ({ PanelResizeHandle: () => null }));
vi.mock("@/components/panels/PanelHost", () => ({
  default: ({ panels }: { panels: { state: { tabs: { id: string; title: string }[] } } }) => (
    <div data-testid="panel-host">
      {panels.state.tabs.map((tab) => (
        <span key={tab.id} data-testid="opened-tab">
          {tab.title}
        </span>
      ))}
    </div>
  ),
}));

import { ClipboardProvider } from "@/contexts/ClipboardContext";
import { SidebarCollapseProvider } from "@/contexts/SidebarCollapseContext";
import { resetLocalPanelsForTest } from "@/components/panels/local-panels";
import WorkspaceFiles from "@/pages/WorkspaceFiles";

const WS = "e8151e04-a27f-4abb-aa7f-a253b0e27170";

const DIRS: Record<string, WorkspaceDirEntry[]> = {
  "": [
    { name: "inbox", path: "inbox", kind: "directory", childCount: 1, modifiedAt: "2026-11-28T00:00:00Z" },
    { name: "releases", path: "releases", kind: "directory", childCount: 1, modifiedAt: "2026-11-28T00:00:00Z" },
    { name: "build", path: "build", kind: "directory", childCount: 1, modifiedAt: "2026-11-28T00:00:00Z" },
    { name: "demos", path: "demos", kind: "directory", childCount: 1, modifiedAt: "2026-11-28T00:00:00Z" },
  ],
  inbox: [
    { name: "3fa9c2d1", path: "inbox/3fa9c2d1", kind: "directory", childCount: 1, modifiedAt: "2026-11-28T00:00:00Z" },
  ],
  "inbox/3fa9c2d1": [
    { name: "photo.png", path: "inbox/3fa9c2d1/photo.png", kind: "file", size: 42, modifiedAt: "2026-11-28T00:00:00Z" },
  ],
  releases: [
    { name: "v4.0", path: "releases/v4.0", kind: "directory", childCount: 1, modifiedAt: "2026-11-28T00:00:00Z" },
  ],
  "releases/v4.0": [
    { name: "changelog.md", path: "releases/v4.0/changelog.md", kind: "file", size: 120, modifiedAt: "2026-11-28T00:00:00Z" },
  ],
  build: [
    { name: "Makefile", path: "build/Makefile", kind: "file", size: 80, modifiedAt: "2026-11-28T00:00:00Z" },
  ],
  demos: [
    { name: "colour-playground.html", path: "demos/colour-playground.html", kind: "file", size: 200, modifiedAt: "2026-11-28T00:00:00Z" },
  ],
};

function renderPage(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <SidebarCollapseProvider>
        <ClipboardProvider>
          <Routes>
            <Route path="/workspaces/:workspaceId" element={<WorkspaceFiles />} />
          </Routes>
        </ClipboardProvider>
      </SidebarCollapseProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  resetLocalPanelsForTest();
  api.getNamedWorkspace.mockReset();
  api.listRemotes.mockReset();
  api.listNamedWorkspaceFiles.mockReset();
  api.getNamedWorkspace.mockResolvedValue({
    workspace: { id: WS, name: "Shared", slug: "shared" },
    mounts: [],
  });
  api.listRemotes.mockResolvedValue([]);
  api.listNamedWorkspaceFiles.mockImplementation(async (_wsId: string, path: string) => {
    const entries = DIRS[path];
    if (!entries) throw new Error("workspace_path_not_directory");
    return { root: "", path, entries };
  });
});

afterEach(() => cleanup());

describe("Files page ?file= deep links", () => {
  it("falls back to the folder view when ?file= names a slash-less folder", async () => {
    renderPage(`/workspaces/${WS}?file=inbox%2F3fa9c2d1`);
    expect(await screen.findByText("photo.png")).toBeInTheDocument();
    expect(screen.queryByTestId("opened-tab")).toBeNull();
  });

  it("falls back to the folder view when ?file= names a dotted folder", async () => {
    renderPage(`/workspaces/${WS}?file=releases%2Fv4.0`);
    expect(await screen.findByText("changelog.md")).toBeInTheDocument();
    expect(screen.queryByTestId("opened-tab")).toBeNull();
  });

  it("opens an extensionless file as a tab beside the Files page instead of listing it as a folder", async () => {
    renderPage(`/workspaces/${WS}?file=build%2FMakefile`);
    await waitFor(() => expect(screen.getByTestId("opened-tab")).toHaveTextContent("Makefile"));
    expect(screen.queryByText(/not a directory/i)).toBeNull();
  });

  it("opens a regular file with an extension as a tab beside the Files page", async () => {
    renderPage(`/workspaces/${WS}?file=demos%2Fcolour-playground.html`);
    await waitFor(() => expect(screen.getByTestId("opened-tab")).toHaveTextContent("colour-playground.html"));
  });
});
