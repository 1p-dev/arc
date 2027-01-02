/** @vitest-environment jsdom */
// private-repo/1p/plans/panels/: the flap collapses the whole tab stack (operator,
// 2026-10-13). Collapsed, the tabs are unmounted, not hidden, so their pages
// free their memory; the flap at the screen's edge brings them back; the
// choice is kept per chat; and a tab the agent opens brings the stack back.

import type { ReactNode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";
import { PanelsToggle } from "@/components/panels/PanelsToggle";
import { setMobilePreviewActive } from "@/lib/mobile-preview-store";
import { requestChatReveal, requestPanelsReveal } from "@/lib/panels-reveal";
import { showPanelsSide } from "@/lib/panels-side";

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
  itemPlaces: null as { offered: readonly string[]; tabs: ReadonlyMap<string, unknown> } | null,
  threadMounts: 0,
  hostProps: [] as Record<string, unknown>[],
  isMobile: false,
  panelsOpen: vi.fn(async () => ({ ok: true })),
  panelsState: { tabs: [] as Array<Record<string, unknown>>, activeTabId: null as string | null, rev: 0 },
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

vi.mock("@/components/assistant-ui/thread", async () => {
  const react = await vi.importActual<typeof import("react")>("react");
  const { useChatItemPlaces } = await import("@/components/chat-items/chat-items-context");
  function MockThread(props: Record<string, unknown>) {
    mocks.threadProps.push(props);
    mocks.itemPlaces = useChatItemPlaces();
    react.useEffect(() => {
      mocks.threadMounts += 1;
    }, []);
    return null;
  }
  return {
    default: MockThread,
  };
});
vi.mock("@/components/assistant-ui/thread/ChatHeaderControls", () => ({ ChatHeaderControls: () => null }));
vi.mock("@/components/chat/AgentSlider", () => ({ AgentSlider: () => null }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  AgentRuntimeProvider: ({ children }: { children: ReactNode }) => children,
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
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mocks.isMobile }));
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
vi.mock("@/components/panels/PanelHost", () => ({
  default: (props: Record<string, unknown>) => {
    mocks.hostProps.push(props);
    return <div data-testid="panel-host" />;
  },
}));
vi.mock("@/components/panels/usePanels", () => ({
  usePanels: () => ({
    state: mocks.panelsState,
    loaded: mocks.panelsLoaded,
    activeTab: null,
    open: mocks.panelsOpen,
    focus: vi.fn(),
    close: vi.fn(),
    saveView: vi.fn(),
  }),
}));
// The panel library needs a real layout to collapse; this test is about wiring.
// It draws the group's children in the order given, each panel and the divider named, so the order can be read.
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => <div data-testid="split">{children}</div>,
  ResizablePanel: ({ children, id, order }: { children: ReactNode; id?: string; order?: number }) => (
    <div data-split-part={id} data-order={order}>
      {children}
    </div>
  ),
  ResizableHandle: () => null,
}));
vi.mock("react-resizable-panels", () => ({
  PanelResizeHandle: () => <div data-split-part="divider" />,
}));

const CHAT = "agent:main:chat-collapse";

function tab(id: string, title: string) {
  return { id, kind: "url", title, source: { url: "https://example.com/" }, openedBy: "agent", openedAt: 1 };
}

function workspace() {
  // The tabs' toggle is drawn by the status corner from what the chat publishes (ruling 31).
  return (
    <MemoryRouter>
      <ChatArtifactWorkspace agentName="main" sessionKey={CHAT} />
      <PanelsToggle />
    </MemoryRouter>
  );
}

describe("the flap that collapses the tabs", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    showPanelsSide("right");
    mocks.isMobile = false;
    mocks.hostProps.length = 0;
    mocks.api.getSessionIndexEntry.mockReset();
    mocks.api.getSessionIndexEntry.mockImplementation(async () => ({}));
    mocks.gateway.request.mockReset();
    mocks.gateway.request.mockResolvedValue({ ok: true });
    mocks.panelsState = { tabs: [tab("t1", "Report"), tab("t2", "Site")], activeTabId: "t1", rev: 2 };
  });

  it("unmounts the whole stack, and the flap at the edge brings it back", async () => {
    render(workspace());
    await act(async () => {});
    expect(screen.getByTestId("panel-host")).toBeTruthy();

    // The flap says whether the tabs are out (2026-10-13 audit).
    expect(screen.getByRole("button", { name: "Hide the tabs" })).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: "Hide the tabs" }));
    expect(screen.queryByTestId("panel-host")).toBeNull();
    expect(screen.getByRole("button", { name: "Show the tabs (2)" })).toHaveAttribute("aria-expanded", "false");
    expect(localStorage.getItem(`player-one:panels-collapsed:${CHAT}`)).toBe("1");
    // The tabs stay with the chat: collapsing closes none of them.
    expect(mocks.gateway.request).not.toHaveBeenCalledWith("panels.close", expect.anything());

    fireEvent.click(screen.getByRole("button", { name: "Show the tabs (2)" }));
    expect(screen.getByTestId("panel-host")).toBeTruthy();
    expect(localStorage.getItem(`player-one:panels-collapsed:${CHAT}`)).toBeNull();
  });

  it("stays collapsed on reload, and a tab the agent opens brings the stack back", async () => {
    localStorage.setItem(`player-one:panels-collapsed:${CHAT}`, "1");
    const view = render(workspace());
    await act(async () => {});
    expect(screen.queryByTestId("panel-host")).toBeNull();

    mocks.panelsState = { tabs: [...mocks.panelsState.tabs, tab("t3", "Map")], activeTabId: "t3", rev: 3 };
    view.rerender(workspace());
    await act(async () => {});
    expect(screen.getByTestId("panel-host")).toBeTruthy();
  });

  it("paints at the width this browser last saw while the runtime's answer is on its way, and remembers the answer (ruling 30)", async () => {
    localStorage.setItem(`player-one:panels-seen:${CHAT}`, "1");
    mocks.panelsState = { tabs: [], activeTabId: null, rev: 0 };
    mocks.panelsLoaded = false;
    try {
      const view = render(workspace());
      await act(async () => {});
      // The narrow chat and the panel's room, before any tab has arrived.
      expect(mocks.threadProps.at(-1)?.squeezed).toBe(true);
      expect(mocks.threadProps.at(-1)?.historyLoading).toBeFalsy();
      expect(screen.queryByTestId("panel-host")).toBeNull();

      // The answer: no tabs after all. The chat widens, and the next visit paints wide.
      mocks.panelsLoaded = true;
      view.rerender(workspace());
      await act(async () => {});
      expect(mocks.threadProps.at(-1)?.squeezed).toBe(false);
      expect(localStorage.getItem(`player-one:panels-seen:${CHAT}`)).toBeNull();
    } finally {
      mocks.panelsLoaded = true;
    }
  });

  it("brings a collapsed stack back when the person asks for the files, even with the Files tab already there", async () => {
    localStorage.setItem(`player-one:panels-collapsed:${CHAT}`, "1");
    mocks.panelsState = { tabs: [{ ...tab("t1", "Files"), kind: "folder", source: { workspaceId: "ws-1" } }], activeTabId: "t1", rev: 1 };
    render(
      <MemoryRouter>
        <ChatArtifactWorkspace agentName="main" sessionKey={CHAT} namedWorkspaceId="ws-1" />
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.queryByTestId("panel-host")).toBeNull();
    // The chat's Files control, handed to the thread as its top-left controls.
    const controls = mocks.threadProps.at(-1)?.topLeft as { props: { onOpenPreview?: () => void } } | undefined;
    const onOpenPreview = controls?.props.onOpenPreview;
    expect(onOpenPreview).toBeTypeOf("function");
    await act(async () => onOpenPreview?.());
    expect(screen.getByTestId("panel-host")).toBeTruthy();
    expect(localStorage.getItem(`player-one:panels-collapsed:${CHAT}`)).toBeNull();
  });

  it("brings a collapsed stack back when a link opens a tab, even one already open (the 2026-10-13 report)", async () => {
    localStorage.setItem(`player-one:panels-collapsed:${CHAT}`, "1");
    mocks.panelsState = {
      tabs: [{ ...tab("t1", "Colour Playground"), kind: "file", source: { workspaceId: "ws-1", path: "demos/colour-playground.html" } }],
      activeTabId: "t1",
      rev: 1,
    };
    render(workspace());
    await act(async () => {});
    expect(screen.queryByTestId("panel-host")).toBeNull();
    const onWorkspaceOpen = mocks.threadProps.at(-1)?.onWorkspaceOpen as (target: { workspaceId: string; path?: string }) => void;
    await act(async () => onWorkspaceOpen({ workspaceId: "ws-1", path: "demos/colour-playground.html" }));
    expect(screen.getByTestId("panel-host")).toBeTruthy();
    expect(localStorage.getItem(`player-one:panels-collapsed:${CHAT}`)).toBeNull();
  });

  it("brings a collapsed stack back when a page link opens a tab", async () => {
    localStorage.setItem(`player-one:panels-collapsed:${CHAT}`, "1");
    render(workspace());
    await act(async () => {});
    expect(screen.queryByTestId("panel-host")).toBeNull();
    const onPreviewUrlOpen = mocks.threadProps.at(-1)?.onPreviewUrlOpen as (target: { url: string }) => void;
    await act(async () => onPreviewUrlOpen({ url: "https://example.com/" }));
    expect(screen.getByTestId("panel-host")).toBeTruthy();
  });
});

describe("the places a chat offers for its cards and to-do lists", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    mocks.isMobile = false;
    mocks.api.getSessionIndexEntry.mockImplementation(async () => ({}));
    mocks.gateway.request.mockResolvedValue({ ok: true });
    mocks.panelsState = { tabs: [{ ...tab("t1", "To-do"), kind: "todo", source: {} }], activeTabId: "t1", rev: 1 };
  });
  const placesOf = async (props: { hideRightPanel?: boolean; readOnly?: boolean }) => {
    const view = render(
      <MemoryRouter>
        <ChatArtifactWorkspace agentName="main" sessionKey={CHAT} {...props} />
      </MemoryRouter>,
    );
    await act(async () => {});
    const { offered, tabs } = mocks.itemPlaces!;
    view.unmount();
    return { offered, inTabs: tabs.size };
  };

  it("are the chat and its tabs, no tab where the page draws none, and nothing to choose in a chat that is only read", async () => {
    expect(await placesOf({})).toEqual({ offered: ["chat", "panel"], inTabs: 1 });
    // The list in the tab stays readable in the chat, since the page has no tab to show it in.
    expect(await placesOf({ hideRightPanel: true })).toEqual({ offered: ["chat"], inTabs: 0 });
    expect(await placesOf({ readOnly: true })).toEqual({ offered: [], inTabs: 1 });
  });

  it("come forward on a phone as an item moves: its tab, then the chat it was put back in", async () => {
    mocks.isMobile = true;
    render(workspace());
    await act(async () => {});
    act(() => requestPanelsReveal(CHAT));
    expect(setMobilePreviewActive).toHaveBeenLastCalledWith(true);
    act(() => requestChatReveal(CHAT));
    expect(setMobilePreviewActive).toHaveBeenLastCalledWith(false);
  });
});

describe("the side of the chat the tabs open on (Frank, 2026-11-18)", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    showPanelsSide("right");
    mocks.isMobile = false;
    mocks.hostProps.length = 0;
    mocks.threadProps.length = 0;
    mocks.gateway.request.mockReset();
    mocks.gateway.request.mockResolvedValue({ ok: true });
    mocks.panelsState = { tabs: [tab("t1", "Report"), tab("t2", "Site")], activeTabId: "t1", rev: 2 };
  });

  /** The split's parts in the order they are drawn, which is the order the pointer, the keys and the focus meet them. */
  const order = () => [...document.querySelectorAll("[data-split-part]")].map((part) => part.getAttribute("data-split-part"));
  const toggle = () => document.querySelector("[data-panels-toggle]");

  it("draws the chat, the divider and the tabs, in that order, on the right, as they have always been", async () => {
    render(workspace());
    await act(async () => {});
    expect(order()).toEqual(["chat", "divider", "tabs"]);
    expect(mocks.hostProps.at(-1)?.side).toBe("right");
    expect(mocks.threadProps.at(-1)?.tabsSide).toBe("right");
  });

  it("draws the tabs, the divider and the chat on the left: the order, the band and the narrow chat all follow", async () => {
    showPanelsSide("left");
    render(workspace());
    await act(async () => {});
    // The tabs come first, so the drag, the divider's keys and the tab order all run from the left.
    expect(order()).toEqual(["tabs", "divider", "chat"]);
    // The registered order says the same, so the library's own pivot is the divider between them.
    expect(document.querySelector('[data-split-part="tabs"]')?.getAttribute("data-order")).toBe("1");
    expect(document.querySelector('[data-split-part="chat"]')?.getAttribute("data-order")).toBe("2");
    expect(mocks.hostProps.at(-1)?.side).toBe("left");
    expect(mocks.threadProps.at(-1)?.tabsSide).toBe("left");
    expect(mocks.threadProps.at(-1)?.squeezed).toBe(true);
    // The tabs still hide and come back from the toggle, which stays in the corner.
    fireEvent.click(screen.getByRole("button", { name: "Hide the tabs" }));
    expect(screen.queryByTestId("panel-host")).toBeNull();
    expect(order()).toEqual(["tabs", "divider", "chat"]);
  });

  it("flips a chat with its tabs open when the person changes the setting, without closing any tab", async () => {
    render(workspace());
    await act(async () => {});
    expect(order()).toEqual(["chat", "divider", "tabs"]);
    const mounted = mocks.threadMounts;
    await act(async () => showPanelsSide("left"));
    expect(order()).toEqual(["tabs", "divider", "chat"]);
    // The chat is not remounted by the flip: its scroll, and the Chat settings window the person flips from, stay.
    expect(mocks.threadMounts).toBe(mounted);
    expect(mocks.hostProps.at(-1)?.side).toBe("left");
    expect(mocks.gateway.request).not.toHaveBeenCalledWith("panels.close", expect.anything());
    await act(async () => showPanelsSide("right"));
    expect(order()).toEqual(["chat", "divider", "tabs"]);
  });

  it("has no side on a phone, where the tabs are a tab of their own beside Chat", async () => {
    showPanelsSide("left");
    mocks.isMobile = true;
    render(workspace());
    await act(async () => {});
    expect(document.querySelector("[data-testid=split]")).toBeNull();
    expect(mocks.hostProps.at(-1)?.side ?? "right").toBe("right");
    // No toggle on a phone at all.
    expect(toggle()).toBeNull();
  });
});
