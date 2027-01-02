/** @vitest-environment jsdom */
// #645: the desktop layout rendered its Thread without onPreviewUrlOpen, so a
// preview-url:// button in chat had nothing to call. The mobile layout had it.
// Since private-repo/1p/plans/panels/ the callback opens a tab through the chat's panels.

import type { ReactNode } from "react";
import { act, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  toastDismiss: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  api: {
    getSessionIndexEntry: vi.fn(),
    uploadNamedWorkspaceFile: vi.fn(),
  },
  gateway: {
    request: vi.fn(),
    onStatus: () => () => {},
  },
  session: {
    forkSession: vi.fn(),
    continueSession: vi.fn(),
  },
  rightPanel: {
    state: { mode: "closed" },
    openTool: vi.fn(),
    openLauncher: vi.fn(),
    close: vi.fn(),
    hasWorkspace: false,
    previewTarget: null,
    openPreview: vi.fn(),
    openUrlPreview: vi.fn(),
    openFlowdown: vi.fn(),
    pushFlowdownSubflow: vi.fn(),
    popFlowdownSubflow: vi.fn(),
    refreshPreview: vi.fn(),
    flowdownTarget: null,
    previewMode: "wide",
    previewUrl: null,
    previewUrlWatchWorkspaceId: null,
    openSeq: 0,
    openForgeGallery: vi.fn(),
    openProviderApproval: vi.fn(),
    forgeSelectedTemplateId: null,
  },
  sidebar: {
    requestHide: vi.fn(),
    requestShow: vi.fn(),
    setPreviewActive: vi.fn(),
  },
  voice: {
    voiceMode: false,
    onVoiceCall: vi.fn(),
    onVoiceEnd: vi.fn(),
  },
  threadProps: [] as Record<string, unknown>[],
  runtimeProps: [] as Record<string, unknown>[],
  panelsOpen: vi.fn(async () => ({ ok: true })),
  panelsLoaded: true,
}));

vi.mock("sonner", () => ({
  toast: Object.assign(mocks.toast, {
    dismiss: mocks.toastDismiss,
    error: mocks.toastError,
    success: mocks.toastSuccess,
  }),
}));

vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => mocks.api,
}));

vi.mock("@/gateway/store", async () => {
  const react = await vi.importActual<typeof import("react")>("react");
  return { GatewayContext: react.createContext(mocks.gateway) };
});

vi.mock("@/components/assistant-ui/thread", () => ({
  default: (props: Record<string, unknown>) => {
    mocks.threadProps.push(props);
    return null;
  },
}));
vi.mock("@/components/assistant-ui/thread/ChatHeaderControls", () => ({ ChatHeaderControls: () => null }));
vi.mock("@/components/chat/AgentSlider", () => ({ AgentSlider: () => null }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  AgentRuntimeProvider: ({ children, ...props }: { children: ReactNode } & Record<string, unknown>) => {
    mocks.runtimeProps.push(props);
    return children;
  },
}));
vi.mock("@/components/pools/ChatPoolOnScreen", () => ({ ChatPoolOnScreen: () => null }));
vi.mock("@/contexts/ChatModelContext", () => ({
  ChatModelProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/contexts/SessionContext", () => ({
  useSession: () => mocks.session,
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
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/right-panel", () => ({
  RightPanel: () => null,
  RightPanelProvider: ({ children }: { children: ReactNode }) => children,
  useRightPanel: () => mocks.rightPanel,
}));
vi.mock("@/components/ui/tabs", () => ({
  Tabs: ({ children }: { children: ReactNode }) => children,
  TabsContent: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/lib/mobile-preview-store", () => ({ setMobilePreviewActive: vi.fn() }));
vi.mock("@/components/panels/PanelHost", () => ({ default: () => null }));
vi.mock("@/components/panels/usePanels", () => ({
  usePanels: () => ({
    state: { tabs: [], activeTabId: null, rev: 0 },
    loaded: mocks.panelsLoaded,
    activeTab: null,
    open: mocks.panelsOpen,
    focus: vi.fn(),
    close: vi.fn(),
    saveView: vi.fn(),
  }),
}));
// The panel library needs a real layout to collapse; this test is about wiring.
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => children,
  ResizablePanel: ({ children }: { children: ReactNode }) => children,
  ResizableHandle: () => null,
}));
vi.mock("react-resizable-panels", () => ({
  PanelResizeHandle: () => null,
}));

const CHAT = "agent:main:chat-desktop";

function workspace() {
  return (
    <MemoryRouter>
      <ChatArtifactWorkspace agentName="main" sessionKey={CHAT} />
    </MemoryRouter>
  );
}

describe("preview-url wiring in the chat workspace (#645)", () => {
  beforeEach(() => {
    sessionStorage.clear();
    mocks.threadProps.length = 0;
    mocks.api.getSessionIndexEntry.mockReset();
    mocks.api.getSessionIndexEntry.mockImplementation(async () => ({}));
    mocks.gateway.request.mockReset();
    mocks.gateway.request.mockResolvedValue({ ok: true });
  });

  it("gives every rendered Thread a way to open a preview URL", async () => {
    render(workspace());
    await waitFor(() => expect(mocks.threadProps.length).toBeGreaterThan(0));
    for (const props of mocks.threadProps) {
      expect(typeof props.onPreviewUrlOpen).toBe("function");
    }
  });

  it("opens a tab through that callback: a browser tab for a fresh viewer, a page tab otherwise", async () => {
    render(workspace());
    await waitFor(() => expect(mocks.threadProps.length).toBeGreaterThan(0));
    const onPreviewUrlOpen = mocks.threadProps.at(-1)?.onPreviewUrlOpen as (
      target: { url: string; mode?: string; cacheBust?: boolean; workspaceId?: string },
    ) => void;
    act(() => onPreviewUrlOpen({ url: "https://example.com/page", mode: "wide", cacheBust: true }));
    expect(mocks.panelsOpen).toHaveBeenCalledWith({
      kind: "browser",
      title: "Browser",
      source: { url: "https://example.com/page" },
    });
    act(() => onPreviewUrlOpen({ url: "https://example.com/site", workspaceId: "ws-1" }));
    expect(mocks.panelsOpen).toHaveBeenLastCalledWith({
      kind: "url",
      title: "example.com",
      source: { url: "https://example.com/site", workspaceId: "ws-1" },
    });
  });

  it("opens a plain workspace link by what its path is: a file as a file, and a refused guess the other way", async () => {
    render(workspace());
    await waitFor(() => expect(mocks.threadProps.length).toBeGreaterThan(0));
    const onWorkspaceOpen = mocks.threadProps.at(-1)?.onWorkspaceOpen as (target: { workspaceId: string; path?: string }) => void;
    // A link to a file without ?preview opened a folder tab and was refused (operator, 2026-10-13).
    mocks.panelsOpen.mockClear();
    await act(async () => onWorkspaceOpen({ workspaceId: "ws-1", path: "demos/colour-playground.html" }));
    expect(mocks.panelsOpen).toHaveBeenCalledTimes(1);
    expect(mocks.panelsOpen).toHaveBeenLastCalledWith({
      kind: "file",
      title: "colour-playground.html",
      source: { workspaceId: "ws-1", path: "demos/colour-playground.html" },
    });
    // A file with no extension is guessed a folder; the runtime's refusal opens it as a file.
    mocks.panelsOpen.mockClear();
    mocks.panelsOpen.mockImplementationOnce(async () => ({ ok: false, code: "not_a_folder", message: "Makefile is not a folder." }) as never);
    await act(async () => onWorkspaceOpen({ workspaceId: "ws-1", path: "Makefile" }));
    expect(mocks.panelsOpen.mock.calls.map((call) => (call as unknown as [{ kind: string }])[0].kind)).toEqual(["folder", "file"]);
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("never holds the chat back while its tabs load", async () => {
    mocks.panelsLoaded = false;
    try {
      render(workspace());
      await waitFor(() => expect(mocks.threadProps.length).toBeGreaterThan(0));
      expect(mocks.threadProps.at(-1)?.historyLoading).toBeFalsy();
    } finally {
      mocks.panelsLoaded = true;
    }
  });
});

describe("an agent's page.navigate in the chat workspace", () => {
  beforeEach(() => {
    mocks.threadProps.length = 0;
    mocks.runtimeProps.length = 0;
    mocks.api.getSessionIndexEntry.mockReset();
    mocks.api.getSessionIndexEntry.mockImplementation(async () => ({}));
  });

  async function navigateTo(path: string) {
    const onPageNavigate = vi.fn();
    render(
      <MemoryRouter>
        <ChatArtifactWorkspace agentName="main" sessionKey={CHAT} onPageNavigate={onPageNavigate} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(mocks.runtimeProps.length).toBeGreaterThan(0));
    const onToolComplete = mocks.runtimeProps.at(-1)?.onToolComplete as (info: Record<string, unknown>) => void;
    act(() => onToolComplete({ toolName: "panel_command", isError: false, args: { command: "page.navigate", path } }));
    return onPageNavigate;
  }

  // The path is agent-written: one the browser reads as another site goes nowhere.
  for (const path of ["/\\evil.example/x", "/\t/evil.example/x", "/x/..//evil.example/x", "//evil.example/x"]) {
    it(`refuses ${JSON.stringify(path)}`, async () => {
      expect(await navigateTo(path)).not.toHaveBeenCalled();
    });
  }

  it("moves to an app path as the browser resolves it", async () => {
    expect(await navigateTo("/x/../manage/vault?tab=items")).toHaveBeenCalledWith("/manage/vault?tab=items");
  });
});
