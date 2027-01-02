/** @vitest-environment jsdom */
// The right panel could only ever be opened by the agent: `workspace_show`
// called `openTool("workspace")` and nothing else did. A person had the thin
// unlabelled edge tab on desktop, and on mobile the Chat/Preview tabs only
// appear once the panel is already showing something, so there was no way in
// at all. These tests drive the real chat workspace, the real panels host and
// the real chat header, and assert the operator's own Preview control opens
// the workspace file browser as a folder tab (private-repo/1p/plans/panels/) -- on both
// layouts. The runtime's half is a small fake: `panels.open` stores the tab
// and `panels.get` answers it, as runtime/src/panels does.

import { forwardRef, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";
import { PanelsToggle } from "@/components/panels/PanelsToggle";
import type { WorkspaceRef } from "@/gateway/jobsApi";

const SESSION_KEY = "agent:main:chat-preview";
const WORKSPACE_ID = "ws-main";

const mocks = vi.hoisted(() => ({
  isMobile: false,
  toast: vi.fn(),
  toastDismiss: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  api: {
    getSessionIndexEntry: vi.fn(),
    uploadNamedWorkspaceFile: vi.fn(),
  },
  gateway: {
    status: "connected",
    request: vi.fn(),
    on: vi.fn(() => () => undefined),
    onStatus: vi.fn(() => () => undefined),
  },
  panels: { tabs: [] as Record<string, unknown>[], activeTabId: null as string | null, rev: 0 },
  session: {
    activeSession: { key: "agent:main:chat-preview" },
    forkSession: vi.fn(),
    continueSession: vi.fn(),
    setChatTitle: vi.fn(),
  },
  sidebar: {
    requestHide: vi.fn(),
    requestShow: vi.fn(),
    setPreviewActive: vi.fn(),
  },
  voice: { voiceMode: false, onVoiceCall: vi.fn(), onVoiceEnd: vi.fn() },
  folders: {
    folders: [],
    pinnedOrder: [] as string[],
    assignChat: vi.fn(),
    assignScopedChats: vi.fn(),
    createFolder: vi.fn(),
    createFolderInProject: vi.fn(),
    foldersForProject: vi.fn(() => []),
    folderOf: vi.fn(() => null),
    setPinnedOrder: vi.fn(),
  },
  explorerProps: [] as Record<string, unknown>[],
}));

vi.mock("sonner", () => ({
  toast: Object.assign(mocks.toast, {
    dismiss: mocks.toastDismiss,
    error: mocks.toastError,
    success: mocks.toastSuccess,
  }),
}));

// --- chat workspace dependencies -------------------------------------------
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => mocks.api }));
vi.mock("@/gateway/store", async () => {
  const react = await vi.importActual<typeof import("react")>("react");
  return { GatewayContext: react.createContext(mocks.gateway) };
});
// Thread is replaced by its `topLeft` slot: that slot IS the chat header, so
// the real ChatHeaderControls still renders and the operator's click is real.
vi.mock("@/components/assistant-ui/thread", () => ({
  default: ({ topLeft }: { topLeft?: ReactNode }) => <div>{topLeft}</div>,
}));
vi.mock("@/components/chat/AgentSlider", () => ({ AgentSlider: () => null }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  AgentRuntimeProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/pools/ChatPoolOnScreen", () => ({ ChatPoolOnScreen: () => null }));
vi.mock("@/contexts/ChatModelContext", () => ({
  ChatModelProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/contexts/VoiceSessionContext", () => ({
  useGlobalVoiceSession: () => mocks.voice,
}));
vi.mock("@/contexts/SidebarCollapseContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/contexts/SidebarCollapseContext")>();
  return {
    ...actual,
    useSidebarCollapse: () => ({ ...actual.SIDEBAR_COLLAPSE_DEFAULT_VALUE, ...mocks.sidebar }),
  };
});
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mocks.isMobile }));
vi.mock("@/lib/mobile-preview-store", () => ({ setMobilePreviewActive: vi.fn() }));
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => children,
  // forwardRef because the workspace holds an imperative handle on the right
  // panel; a plain function component makes React warn on every render.
  ResizablePanel: forwardRef(({ children }: { children?: ReactNode }, _ref: unknown) => children),
  ResizableHandle: () => null,
}));
vi.mock("react-resizable-panels", () => ({ PanelResizeHandle: () => null }));

// --- right panel: real provider and panel, stubbed leaf panes ---------------
vi.mock("@/components/workspace/WorkspaceExplorer", () => ({
  default: forwardRef((props: Record<string, unknown>, _ref: unknown) => {
    mocks.explorerProps.push(props);
    return (
      <div data-testid="workspace-browser">
        Workspace browser for {String(props.namedWorkspaceId)}
      </div>
    );
  }),
}));
vi.mock("@/components/right-panel/FilePreviewPane", () => ({ default: () => null }));
vi.mock("@/components/right-panel/UrlPreviewPane", () => ({ default: () => null }));
vi.mock("@/components/right-panel/FlowdownPane", () => ({ default: () => null }));
vi.mock("@/components/right-panel/ForgePane", () => ({ default: () => null }));
vi.mock("@/components/right-panel/ProviderApprovalPane", () => ({ default: () => null }));

// --- chat header controls dependencies -------------------------------------
vi.mock("@/contexts/SessionContext", () => ({
  parseAgentIdFromKey: () => "main",
  useSession: () => mocks.session,
}));
vi.mock("@/contexts/SubagentInlineContext", () => ({
  useSubagentInline: () => ({ showInline: false, toggle: vi.fn() }),
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: false,
    lastProjectId: "project-a",
    projects: [{ id: "project-a", name: "Project A" }],
    pinnedProjectIds: new Set<string>(),
  }),
}));
vi.mock("@/contexts/SiteSettingsContext", () => ({
  useSiteSettings: () => ({ settings: { siteName: "Player One", siteDescription: "" } }),
}));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
  useGatewayStatus: () => ({ status: mocks.gateway.status, error: null }),
  useFeatures: () => null,
}));
vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: () => undefined,
}));
vi.mock("@/hooks/useChatFolders", () => ({
  useChatFolders: () => mocks.folders,
  useAllProjectChatFolders: () => mocks.folders,
}));
vi.mock("@/monitors/hooks", () => ({
  renameSession: vi.fn(),
  useAgentList: () => [{ id: "main", name: "Main" }],
  useSessionGroup: () => ({ rootKey: SESSION_KEY, activeKey: SESSION_KEY, members: [] as unknown[] }),
}));

import { clearSessionIndexReadCache } from "@/gateway/sessionIndexReadCache";
import { resetPanelsStoreForTest } from "@/components/panels/panels-store";

function renderChat({
  namedWorkspaceId,
  jobId,
  workspaces,
}: { namedWorkspaceId?: string; jobId?: string; workspaces?: WorkspaceRef[] } = {}) {
  return render(
    <MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
      <ChatArtifactWorkspace
        agentName="main"
        sessionKey={SESSION_KEY}
        namedWorkspaceId={namedWorkspaceId}
        jobId={jobId}
        workspaces={workspaces}
      />
      <PanelsToggle />
    </MemoryRouter>,
  );
}

// The chat's Files item, first in the actions menu (the bar has no Files button,
// operator 2026-11-13). Opens the menu with a pointer press, as a person does.
async function openActionsMenu() {
  const trigger = await screen.findByRole("button", { name: "Chat actions" });
  await act(async () => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    await Promise.resolve();
  });
  await screen.findByRole("menu");
}

async function openFilesFromMenu() {
  await openActionsMenu();
  fireEvent.click(screen.getByRole("menuitem", { name: "Files" }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isMobile = false;
  mocks.explorerProps.length = 0;
  sessionStorage.clear();
  localStorage.clear();
  clearSessionIndexReadCache(mocks.gateway as never);
  mocks.api.getSessionIndexEntry.mockResolvedValue({});
  resetPanelsStoreForTest();
  mocks.panels = { tabs: [], activeTabId: null, rev: 0 };
  mocks.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "panels.get") return { ok: true, payload: { exists: true, state: mocks.panels } };
    if (method === "panels.open") {
      const existing = mocks.panels.tabs.find((t) => t.kind === params.kind);
      const tab = existing ?? { id: `t${mocks.panels.rev + 1}`, kind: params.kind, title: params.title, source: params.source, openedBy: "operator", openedAt: 1 };
      mocks.panels = { tabs: existing ? mocks.panels.tabs : [...mocks.panels.tabs, tab], activeTabId: tab.id as string, rev: mocks.panels.rev + 1 };
      return { ok: true, payload: { ok: true, state: mocks.panels, tabId: tab.id } };
    }
    return { ok: true, payload: {} };
  });
  // jsdom has no PointerEvent: without it the press loses its button and Radix ignores it.
  vi.stubGlobal("PointerEvent", MouseEvent);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("person-side preview control", () => {
  it("opens the workspace file browser in the right panel on desktop", async () => {
    renderChat({ namedWorkspaceId: WORKSPACE_ID });
    // The bar itself has no Files button; the menu item is the way in.
    await waitFor(() => expect(screen.getByTestId("chat-header-controls")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Open files" })).not.toBeInTheDocument();

    // The panel starts closed -- nothing has asked for it yet.
    expect(screen.queryByTestId("workspace-browser")).not.toBeInTheDocument();

    await openFilesFromMenu();

    expect(mocks.gateway.request).toHaveBeenCalledWith("panels.open", {
      sessionKey: SESSION_KEY,
      kind: "folder",
      title: "Files",
      source: { workspaceId: WORKSPACE_ID },
    });
    const browser = await screen.findByTestId("workspace-browser");
    expect(browser).toHaveTextContent(`Workspace browser for ${WORKSPACE_ID}`);
    expect(mocks.explorerProps.at(-1)?.mode).toBe("compact");
    // One tab: a lone tab on the band, named by its title.
    expect(document.querySelector("[data-panels-title]")?.textContent).toBe("Files");
  });

  it("switches the mobile Preview tab to the workspace browser", async () => {
    mocks.isMobile = true;
    renderChat({ namedWorkspaceId: WORKSPACE_ID });

    // Mobile has no edge tab, and the Chat/Preview bar only exists once the
    // panel is open -- so before the click there is no route in.
    expect(screen.queryByRole("tab", { name: "Preview" })).not.toBeInTheDocument();

    await openFilesFromMenu();

    expect(await screen.findByTestId("workspace-browser")).toBeInTheDocument();
    // The tab bar is now present and sitting on Preview, so Chat is one tap back.
    expect(screen.getByRole("tab", { name: "Preview" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Chat" })).toBeInTheDocument();
  });

  it("stamps the first-open flag so the discovery pulse stops", async () => {
    renderChat({ namedWorkspaceId: WORKSPACE_ID });

    await openFilesFromMenu();

    await waitFor(() => {
      expect(localStorage.getItem("aa:right-panel:opened-once")).toBe("1");
    });
  });

  it("offers no Files item when the chat has no workspace to browse", async () => {
    renderChat();

    await waitFor(() => {
      expect(screen.getByTestId("chat-header-controls")).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: "Open files" })).not.toBeInTheDocument();
    await openActionsMenu();
    expect(screen.queryByRole("menuitem", { name: "Files" })).not.toBeInTheDocument();
  });

  it("re-asserts the open on a second press so a collapsed panel comes back", async () => {
    renderChat({ namedWorkspaceId: WORKSPACE_ID });

    await openFilesFromMenu();
    await screen.findByTestId("workspace-browser");
    const before = mocks.sidebar.setPreviewActive.mock.calls.length;

    await openFilesFromMenu();

    // Still the one folder tab: opening what is open focuses it rather than adding another.
    expect(screen.getByTestId("workspace-browser")).toBeInTheDocument();
    expect(mocks.gateway.request.mock.calls.filter(([method]) => method === "panels.open")).toHaveLength(2);
    await waitFor(() => expect(mocks.panels.tabs).toHaveLength(1));
    expect(mocks.sidebar.setPreviewActive.mock.calls.length).toBeGreaterThanOrEqual(before);
  });

  it("opens a job's workspace at the job's own folder, named by its label (ruling 29)", async () => {
    renderChat({
      jobId: "job-7",
      workspaces: [{ provider: "local", uri: "/w", workspaceId: "ws-job", path: "jobs/2026/Oct/report", label: "Report files" }],
    });

    await openFilesFromMenu();

    expect(mocks.gateway.request).toHaveBeenCalledWith("panels.open", {
      sessionKey: SESSION_KEY,
      kind: "folder",
      title: "Report files",
      source: { workspaceId: "ws-job", path: "jobs/2026/Oct/report" },
    });
  });

  it("has no toggle and no launcher when the chat has neither tabs nor a workspace (ruling 27)", async () => {
    renderChat();
    await waitFor(() => expect(screen.getByTestId("chat-header-controls")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /tabs/ })).toBeNull();
  });

  it("shows no toggle on the new-chat page, where there is no chat yet to hold a tab (2026-10-13)", async () => {
    render(
      <MemoryRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <ChatArtifactWorkspace agentName="main" namedWorkspaceId={WORKSPACE_ID} />
        <PanelsToggle />
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.queryByRole("button", { name: /tabs|files/i })).toBeNull();
  });

  it("offers the toggle to open the files in a chat with a workspace and no tabs", async () => {
    renderChat({ namedWorkspaceId: WORKSPACE_ID });
    fireEvent.click(await screen.findByRole("button", { name: "Open the files" }));
    expect(mocks.gateway.request).toHaveBeenCalledWith("panels.open", expect.objectContaining({ kind: "folder" }));
  });
});
