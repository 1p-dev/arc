/** @vitest-environment jsdom */
// A chat with its tabs (a preview) open holds the sidebar collapsed, the hover-reveal mode (Frank, 2026-11-15: "when
// preview is open the side panel should be in collapsed mode"), from its first paint and with no open frame between:
// on a reload, where the chat is drawn only after the agent list and the shell reads the hint from the path
// (SidebarCollapseProvider's previewExpected), and on a move from chat to chat, where the chat that leaves gives the
// sidebar back before the next one takes it, in one commit. The operator's own aa:sidebarHidden is never written.

import { useLayoutEffect, type ReactNode } from "react";
import { act, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";
import {
  SIDEBAR_HIDDEN_STORAGE_KEY,
  SidebarCollapseProvider,
  useSidebarCollapse,
} from "@/contexts/SidebarCollapseContext";
import { chatShowsTabsAtFirstPaint } from "@/lib/chat-panels-memory";

type PanelsState = { tabs: Array<Record<string, unknown>>; activeTabId: string | null; rev: number };

const mocks = vi.hoisted(() => ({
  api: { getSessionIndexEntry: vi.fn(async () => ({})), uploadNamedWorkspaceFile: vi.fn() },
  gateway: { request: vi.fn(async () => ({ ok: true })) },
  session: { forkSession: vi.fn(), continueSession: vi.fn() },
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
  voice: { voiceMode: false, onVoiceCall: vi.fn(), onVoiceEnd: vi.fn() },
  panelsBySession: {} as Record<string, PanelsState>,
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { dismiss: vi.fn(), error: vi.fn(), success: vi.fn() }),
}));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => mocks.api }));
vi.mock("@/gateway/store", async () => {
  const react = await vi.importActual<typeof import("react")>("react");
  return { GatewayContext: react.createContext(mocks.gateway) };
});
vi.mock("@/components/assistant-ui/thread", () => ({ default: () => null }));
vi.mock("@/components/assistant-ui/thread/ChatHeaderControls", () => ({ ChatHeaderControls: () => null }));
vi.mock("@/components/chat/AgentSlider", () => ({ AgentSlider: () => null }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  AgentRuntimeProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/pools/ChatPoolOnScreen", () => ({ ChatPoolOnScreen: () => null }));
vi.mock("@/contexts/ChatModelContext", () => ({
  ChatModelProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => mocks.session }));
vi.mock("@/contexts/VoiceSessionContext", () => ({ useGlobalVoiceSession: () => mocks.voice }));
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
  usePanels: (sessionKey: string | undefined) => ({
    state: (sessionKey && mocks.panelsBySession[sessionKey]) || { tabs: [], activeTabId: null, rev: 0 },
    loaded: true,
    activeTab: null,
    open: vi.fn(async () => ({ ok: true })),
    focus: vi.fn(),
    close: vi.fn(),
    saveView: vi.fn(),
  }),
}));
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => children,
  ResizablePanel: ({ children }: { children: ReactNode }) => children,
  ResizableHandle: () => null,
}));
vi.mock("react-resizable-panels", () => ({ PanelResizeHandle: () => null }));

const PREVIEW_CHAT = "agent:main:aa:983c2a4c-d328-453e-82bc-e87845e02915";
const PREVIEW_PATH = "/chat/agent/main/aa/983c2a4c-d328-453e-82bc-e87845e02915";
const OTHER_PREVIEW_CHAT = "agent:main:aa:second-preview";
const PLAIN_CHAT = "agent:main:aa:no-preview";

function withTabs(): PanelsState {
  return {
    tabs: [{ id: "t1", kind: "url", title: "Preview", source: { url: "https://example.com/" }, openedBy: "agent", openedAt: 1 }],
    activeTabId: "t1",
    rev: 1,
  };
}

/** Every value the sidebar's desktop `hidden` took, the way Sidebar.tsx reads it (the choice or the preview's hold). */
function SidebarProbe({ renders, commits }: { renders: boolean[]; commits: boolean[] }) {
  const { hidden, overrideHidden } = useSidebarCollapse();
  const collapsed = hidden || overrideHidden;
  renders.push(collapsed);
  useLayoutEffect(() => {
    commits.push(collapsed);
  });
  return null;
}

beforeEach(() => {
  localStorage.clear();
  mocks.panelsBySession = {};
  // The operator's own choice: the sidebar pinned.
  localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "0");
});

describe("the hint read from the path", () => {
  it("names a chat this browser last saw with tabs, unless the flap collapsed them", () => {
    expect(chatShowsTabsAtFirstPaint(PREVIEW_PATH)).toBe(false);
    localStorage.setItem(`player-one:panels-seen:${PREVIEW_CHAT}`, "1");
    expect(chatShowsTabsAtFirstPaint(PREVIEW_PATH)).toBe(true);
    localStorage.setItem(`player-one:panels-collapsed:${PREVIEW_CHAT}`, "1");
    expect(chatShowsTabsAtFirstPaint(PREVIEW_PATH)).toBe(false);
    expect(chatShowsTabsAtFirstPaint("/")).toBe(false);
    expect(chatShowsTabsAtFirstPaint("/admin/accounts")).toBe(false);
  });
});

describe("a reload on a chat with a preview", () => {
  it("draws the sidebar collapsed on the first render, before the chat is drawn, and never open", async () => {
    localStorage.setItem(`player-one:panels-seen:${PREVIEW_CHAT}`, "1");
    mocks.panelsBySession[PREVIEW_CHAT] = withTabs();
    const renders: boolean[] = [];
    const commits: boolean[] = [];
    const shell = (chat: ReactNode) => (
      <MemoryRouter>
        <SidebarCollapseProvider previewExpected={chatShowsTabsAtFirstPaint(PREVIEW_PATH)}>
          <SidebarProbe renders={renders} commits={commits} />
          {chat}
        </SidebarCollapseProvider>
      </MemoryRouter>
    );
    // The shell paints while the chat still waits for the agent list.
    const view = render(shell(null));
    expect(renders[0]).toBe(true);
    // Then the chat is drawn with its tabs, and confirms the hold.
    view.rerender(shell(<ChatArtifactWorkspace key={PREVIEW_CHAT} agentName="main" sessionKey={PREVIEW_CHAT} />));
    await act(async () => {});
    expect(renders.every(Boolean)).toBe(true);
    expect(commits.every(Boolean)).toBe(true);
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("0");
  });

  it("leaves a chat without a preview at the operator's own choice", () => {
    const renders: boolean[] = [];
    const commits: boolean[] = [];
    render(
      <SidebarCollapseProvider previewExpected={chatShowsTabsAtFirstPaint("/chat/agent/main/aa/no-preview")}>
        <SidebarProbe renders={renders} commits={commits} />
      </SidebarCollapseProvider>,
    );
    expect(renders.some(Boolean)).toBe(false);
  });

  it("takes the hold in the render that moves to a chat with a preview, before that chat is drawn", () => {
    localStorage.setItem(`player-one:panels-seen:${PREVIEW_CHAT}`, "1");
    const renders: boolean[] = [];
    const commits: boolean[] = [];
    const shell = (path: string) => (
      <SidebarCollapseProvider previewExpected={chatShowsTabsAtFirstPaint(path)}>
        <SidebarProbe renders={renders} commits={commits} />
      </SidebarCollapseProvider>
    );
    const view = render(shell("/admin/accounts"));
    expect(commits).toEqual([false]);
    view.rerender(shell(PREVIEW_PATH));
    expect(commits).toEqual([false, true]);
  });
});

describe("moving from chat to chat", () => {
  function chatShell(sessionKey: string, renders: boolean[], commits: boolean[]) {
    // As Layout and Index do: the shell reads the hint from the chat's path, and Index keys the chat on its session,
    // so every move remounts it. The chat writes panels-seen itself once its tabs have loaded.
    const path = `/chat/${sessionKey.split(":").join("/")}`;
    return (
      <MemoryRouter>
        <SidebarCollapseProvider previewExpected={chatShowsTabsAtFirstPaint(path)}>
          <SidebarProbe renders={renders} commits={commits} />
          <ChatArtifactWorkspace key={sessionKey} agentName="main" sessionKey={sessionKey} />
        </SidebarCollapseProvider>
      </MemoryRouter>
    );
  }

  it("keeps the sidebar collapsed from one chat with a preview to the next, with no open frame", async () => {
    mocks.panelsBySession[PREVIEW_CHAT] = withTabs();
    mocks.panelsBySession[OTHER_PREVIEW_CHAT] = withTabs();
    const renders: boolean[] = [];
    const commits: boolean[] = [];
    const view = render(chatShell(PREVIEW_CHAT, renders, commits));
    await act(async () => {});
    expect(commits.at(-1)).toBe(true);
    const before = commits.length;
    view.rerender(chatShell(OTHER_PREVIEW_CHAT, renders, commits));
    await act(async () => {});
    expect(commits.slice(before).every(Boolean)).toBe(true);
    expect(commits.at(-1)).toBe(true);
  });

  it("gives the sidebar back for a chat without a preview, and takes it again on the way back, with no flash", async () => {
    mocks.panelsBySession[PREVIEW_CHAT] = withTabs();
    const renders: boolean[] = [];
    const commits: boolean[] = [];
    const view = render(chatShell(PREVIEW_CHAT, renders, commits));
    await act(async () => {});
    expect(commits.at(-1)).toBe(true);

    let before = commits.length;
    view.rerender(chatShell(PLAIN_CHAT, renders, commits));
    await act(async () => {});
    // The commit that swaps the chats still carries the hold: the leaving chat's reset runs in that commit's layout
    // phase and its re-render lands before the browser paints. From then on the sidebar is the operator's, and stays.
    const toPlain = commits.slice(before);
    expect(toPlain.at(-1)).toBe(false);
    expect(toPlain.slice(toPlain.indexOf(false)).some(Boolean)).toBe(false);

    before = commits.length;
    view.rerender(chatShell(PREVIEW_CHAT, renders, commits));
    await act(async () => {});
    expect(commits.slice(before).every(Boolean)).toBe(true);
    expect(commits.at(-1)).toBe(true);
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("0");
  });
});
