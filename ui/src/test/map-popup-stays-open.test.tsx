/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AssistantRuntimeProvider, ComposerPrimitive, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { useEffect, useState, type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerTextInput } from "@/components/assistant-ui/thread/composer-input";
import { AgentSlider } from "@/components/chat/AgentSlider";
import OperatorInbox from "@/components/OperatorInbox";
import { InboxSourcesProvider } from "@/components/inbox-unified/InboxSources";
import { InboxPanelHost } from "@/components/inbox-unified/InboxSurfaces";
import { preloadOrgPopup } from "@/components/org-popup/org-preload";
import { resetInboxPanelForTests } from "@/lib/inbox/inbox-open";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { GatewayContext } from "@/gateway/store";
import type { OperatorRequest } from "@/gateway/jobsApi";
import type { OrgSession } from "@/components/org-popup/org-types";
import type { SessionTeam } from "@/hooks/useSessionTeam";
import { isModalOpen } from "@/lib/modal-open";
import { DIVISIONS, ENTRIES, LUMI, MAI, NOW, SESSIONS, WREN } from "./org-popup-fixtures";
import { resetFakeInboxList, setInboxEntries } from "./helpers/inbox-fake-list";

const mocks = vi.hoisted(() => {
  const emptyList: OperatorRequest[] = [];
  const agents = [
    { id: "main", name: "Mia" },
    { id: "coder", name: "Hawk" },
  ];
  return {
    openChat: vi.fn(),
    openFullMap: vi.fn(async () => "panel"),
    navigateInProject: vi.fn(),
    selectProjectForNavigation: vi.fn(),
    agents,
    agentsMonitor: { data: { agents } },
    chatShares: { members: [] },
    shareJoinRequests: { requests: [] },
    refreshShares: vi.fn(),
    execApprovals: {
      approvals: [],
      overdue: [],
      expired: [],
      resolvingId: null,
      resolve: vi.fn(async () => ({ ok: true })),
    },
    activeContactMode: { active: null, modes: [], refresh: vi.fn(async () => undefined) },
    siteAssist: { openWithPrompt: vi.fn() },
    project: {
      enabled: false,
      ready: true,
      allProjects: true,
      projects: [],
      scopeProjectId: undefined,
      lastProjectId: undefined,
    },
    gwStatus: { status: "connected" as const, error: null },
    jobsApi: {
      getJob: vi.fn(),
      startRun: vi.fn(),
      listOperatorRequests: vi.fn(async () => emptyList),
    },
    operatorInbox: {
      messages: [],
      markRead: vi.fn(async () => true),
      markAllRead: vi.fn(async () => true),
    },
    bellRetry: vi.fn(),
    bellRespond: vi.fn(async () => true),
    bellExplain: vi.fn(async () => ({ ok: true })),
    bellCancel: vi.fn(async () => true),
    bellMarkNoticesRead: vi.fn(async () => true),
    bellClaimAction: vi.fn(async () => null),
    bellFinaliseAction: vi.fn(async () => undefined),
    bellReleaseAction: vi.fn(async () => undefined),
    bellRequests: [] as OperatorRequest[],
    emptyList,
    bellListeners: new Set<() => void>(),
    setBellRequests(next: OperatorRequest[]) {
      this.bellRequests = next;
      for (const listener of this.bellListeners) listener();
    },
  };
});

vi.mock("@/components/apps/useOpenFullMap", () => ({ useOpenFullMap: () => mocks.openFullMap }));
vi.mock("@/hooks/useOpenChat", () => ({ useOpenChat: () => mocks.openChat }));
vi.mock("@/hooks/useProjectAwareNavigate", () => ({
  useProjectAwareNavigate: () => mocks.navigateInProject,
  useSelectProjectForNavigation: () => mocks.selectProjectForNavigation,
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => mocks.agents,
  useAgentsMonitor: () => mocks.agentsMonitor,
}));
vi.mock("@/components/sharing/useChatShares", () => ({
  useChatShares: () => mocks.chatShares,
  useShareJoinRequests: () => mocks.shareJoinRequests,
  useRefreshShares: () => mocks.refreshShares,
}));
vi.mock("@/gateway/execApprovals", () => ({
  useExecApprovals: () => mocks.execApprovals,
  approvalProgramsOf: () => [],
  describeAlwaysAllow: () => "",
  expiredApprovalMessage: () => "",
}));
vi.mock("@/gateway/notificationsApi", () => ({
  useActiveContactMode: () => mocks.activeContactMode,
  formatModeUntil: () => null,
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => mocks.siteAssist,
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => mocks.project,
}));
// The Inbox's own list and action runner: the list a test sets, and a runner that runs nothing.
vi.mock("@/lib/inbox/useInboxList", async () => ({
  useInboxList: (await import("./helpers/inbox-fake-list")).useFakeInboxList,
}));
vi.mock("@/hooks/useOperatorActionRunner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useOperatorActionRunner")>()),
  useOperatorActionRunner: () => ({ runAction: vi.fn(), openingRequestId: null }),
}));
vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: () => {},
}));
vi.mock("@/gateway/hooks", async (original) => ({
  ...(await original<typeof import("@/gateway/hooks")>()),
  useGatewayStatus: () => mocks.gwStatus,
}));
vi.mock("@/gateway/jobsApi", async (original) => {
  const actual = await original<typeof import("@/gateway/jobsApi")>();
  return {
    ...actual,
    useJobsApi: () => mocks.jobsApi,
    useOperatorInbox: () => mocks.operatorInbox,
    useOperatorRequests: () => {
      const [, setTick] = useState(0);
      useEffect(() => {
        const cb = () => setTick((n) => n + 1);
        mocks.bellListeners.add(cb);
        return () => {
          mocks.bellListeners.delete(cb);
        };
      }, []);
      return {
        requests: mocks.bellRequests,
        notices: mocks.emptyList,
        counts: null,
        serverFiltered: false,
        hasMore: false,
        loadingMore: false,
        loadMore: undefined,
        error: null,
        retry: mocks.bellRetry,
        respond: mocks.bellRespond,
        explain: mocks.bellExplain,
        cancel: mocks.bellCancel,
        markNoticesRead: mocks.bellMarkNoticesRead,
        claimAction: mocks.bellClaimAction,
        finaliseAction: mocks.bellFinaliseAction,
        releaseAction: mocks.bellReleaseAction,
      };
    },
  };
});
vi.mock("framer-motion", async (original) => ({
  ...(await original<typeof import("framer-motion")>()),
  useReducedMotion: () => true,
}));

const TEAM: SessionTeam = {
  rootKey: MAI,
  depthMax: 2,
  leads: [
    {
      key: MAI,
      agentId: "main",
      childKeys: [LUMI],
      role: "root",
      depth: 0,
      rootKey: MAI,
      lastActiveAt: new Date(NOW).toISOString(),
      messageCount: 3,
      status: "idle",
    },
    {
      key: LUMI,
      parentKey: MAI,
      agentId: "main",
      childKeys: [WREN],
      role: "child",
      depth: 1,
      rootKey: MAI,
      lastActiveAt: new Date(NOW).toISOString(),
      messageCount: 3,
      status: "idle",
    },
  ],
  current: {
    key: WREN,
    parentKey: LUMI,
    agentId: "coder",
    childKeys: [],
    role: "child",
    depth: 2,
    rootKey: MAI,
    lastActiveAt: new Date(NOW).toISOString(),
    messageCount: 2,
    status: "idle",
  },
  helpers: {
    active: [],
    moreCount: 0,
  },
  totalHelpers: 1,
};

function createBellRequest(id: string, question: string): OperatorRequest {
  return {
    id,
    token: `tok-${id}`,
    question,
    source: { kind: "agent", agentId: "main", sessionKey: LUMI },
    urgency: "normal",
    channels: ["in-app"],
    status: "pending",
    createdAt: new Date(NOW).toISOString(),
    explainable: true,
  };
}

function createFakeGateway(initialSessions: OrgSession[] = SESSIONS) {
  let sessions = initialSessions;
  let failTeam = false;
  const listeners = new Map<string, Set<(payload: unknown) => void>>();

  const emit = (event: string, payload: unknown) => {
    const handlers = listeners.get(event);
    if (!handlers) return;
    for (const handler of handlers) handler(payload);
  };

  const gw = {
    status: "connected" as const,
    request: vi.fn(async (method: string) => {
      if (method === "session_team.get") {
        if (failTeam) return { ok: false, error: { message: "transient error" } };
        return { ok: true, payload: { team: TEAM } };
      }
      if (method === "arc.tree") {
        return { ok: true, payload: { ok: true, rootKey: MAI, sessions, divisions: DIVISIONS, truncated: false } };
      }
      if (method === "journal.query") {
        return { ok: true, payload: { ok: true, entries: ENTRIES, nextCursor: null } };
      }
      return { ok: true, payload: {} };
    }),
    on: (event: string, handler: (payload: unknown) => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(handler);
      return () => set?.delete(handler);
    },
  };

  return {
    gw,
    emit,
    setSessions: (next: OrgSession[]) => {
      sessions = next;
      emit("arc.changed", { what: "journal", rootKey: MAI, sessionKey: LUMI });
      emit("sessions.changed", { sessionKey: WREN, parentSessionKey: LUMI, reason: "subagent-status" });
    },
    setFailTeam: (fail: boolean) => {
      failTeam = fail;
    },
  };
}

const identity = (message: ThreadMessageLike) => message;

function ChatHarness({
  gw,
  queryClient,
  running,
  messages,
  onCancel,
  children,
}: {
  gw: ReturnType<typeof createFakeGateway>["gw"];
  queryClient: QueryClient;
  running: boolean;
  messages: ThreadMessageLike[];
  onCancel: () => void;
  children?: ReactNode;
}) {
  const runtime = useExternalStoreRuntime<ThreadMessageLike>({
    messages,
    isRunning: running,
    convertMessage: identity,
    onNew: async () => {},
    onCancel: async () => onCancel(),
  });
  return (
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <GatewayContext.Provider value={gw as unknown as React.ContextType<typeof GatewayContext>}>
          <AssistantRuntimeProvider runtime={runtime}>
            <div data-testid="outside-area">
              <button type="button" data-testid="outside-button">
                Outside
              </button>
            </div>
            <InboxSourcesProvider>
              <OperatorInbox />
              <InboxPanelHost />
              <AgentSlider sessionKey={WREN} />
            </InboxSourcesProvider>
            <ComposerPrimitive.Root>
              <ComposerTextInput placeholder="Write to Mia" autoFocus />
            </ComposerPrimitive.Root>
            {children}
          </AssistantRuntimeProvider>
        </GatewayContext.Provider>
      </QueryClientProvider>
    </MemoryRouter>
  );
}

// The pop-up's lazy chunk, fetched once up front as a hover would: its first fetch can outlast findBy's second on a
// busy machine.
beforeAll(async () => {
  await preloadOrgPopup();
});

beforeEach(() => {
  mocks.bellListeners.clear();
  mocks.bellRequests = [createBellRequest("bell-req-1", "Approve the release?")];
  resetInboxPanelForTests();
  resetFakeInboxList();
  setInboxEntries([createBellRequest("bell-req-1", "Approve the release?")]);
});

afterEach(() => {
  mocks.bellListeners.clear();
  cleanup();
  vi.restoreAllMocks();
});

describe("map pop-up and the Inbox panel stay open across chat and session events", () => {
  it("keeps the map pop-up open with focus on its control on thread.runStart, stream deltas, tool calls, team-chat cards, and session updates", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fake = createFakeGateway(SESSIONS);
    const onCancel = vi.fn();
    let messages: ThreadMessageLike[] = [];

    const view = render(<ChatHarness gw={fake.gw} queryClient={queryClient} running={false} messages={messages} onCancel={onCancel} />);

    const mapButton = await screen.findByTestId("show-helpers-button");
    fireEvent.click(mapButton);

    // The first open mounts the pop-up's lazy body; on a busy machine that outlasts findBy's one second.
    const popup = await screen.findByTestId("org-popup", {}, { timeout: 5_000 });
    const openLiveArc = (await screen.findByTestId("open-live-arc-button")) as HTMLButtonElement;
    act(() => openLiveArc.focus());
    expect(document.activeElement).toBe(openLiveArc);

    // 1) Real thread.runStart (isRunning: false -> true), streaming deltas, tool call, team-chat card, and new message.
    messages = [{ id: "m-1", role: "assistant", content: [{ type: "text", text: "Starting..." }] }];
    view.rerender(<ChatHarness gw={fake.gw} queryClient={queryClient} running messages={messages} onCancel={onCancel} />);

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(screen.getByTestId("org-popup")).toBe(popup);
    expect(document.activeElement).toBe(openLiveArc);

    messages = [
      {
        id: "m-1",
        role: "assistant",
        content: [
          { type: "text", text: "Starting... calling questions tool" },
          { type: "tool-call", toolCallId: "tc-1", toolName: "questions", args: { action: "ask" }, argsText: "{\"action\":\"ask\"}" },
          { type: "text", text: "[Team chat card: helper replied]" },
        ],
      },
    ];
    view.rerender(<ChatHarness gw={fake.gw} queryClient={queryClient} running messages={messages} onCancel={onCancel} />);

    // Session list update + transient session_team.get error must not unmount the open pop-up.
    fake.setFailTeam(true);
    act(() => {
      fake.setSessions([...SESSIONS]);
      void queryClient.invalidateQueries({ queryKey: ["session-team", WREN] });
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(screen.getByTestId("org-popup")).toBe(popup);
    expect(document.activeElement).toBe(openLiveArc);

    // Pressing Escape while a run is active closes the pop-up and does NOT cancel the running chat.
    fireEvent.keyDown(openLiveArc, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("org-popup")).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onCancel).not.toHaveBeenCalled();

    // Once closed, a subsequent run start returns focus to the composer the way it does today.
    fake.setFailTeam(false);
    act(() => {
      void queryClient.invalidateQueries({ queryKey: ["session-team", WREN] });
    });
    view.rerender(<ChatHarness gw={fake.gw} queryClient={queryClient} running={false} messages={messages} onCancel={onCancel} />);
    act(() => screen.getByTestId("outside-button").focus());
    view.rerender(<ChatHarness gw={fake.gw} queryClient={queryClient} running messages={messages} onCancel={onCancel} />);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByPlaceholderText("Write to Mia")));

    // Re-open and verify a real pointer click on the composer closes the pop-up and focuses the composer.
    const reopenedMapButton = await screen.findByTestId("show-helpers-button");
    fireEvent.click(reopenedMapButton);
    await screen.findByTestId("org-popup");
    const composer = screen.getByPlaceholderText("Write to Mia");
    fireEvent.pointerDown(composer);
    act(() => composer.focus());
    await waitFor(() => expect(screen.queryByTestId("org-popup")).toBeNull());
    expect(document.activeElement).toBe(composer);
    expect(isModalOpen()).toBe(false);
  });

  it("keeps the Inbox panel open with focus inside it on inbox updates and real thread.runStart", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fake = createFakeGateway();
    const onCancel = vi.fn();
    let messages: ThreadMessageLike[] = [];

    const view = render(<ChatHarness gw={fake.gw} queryClient={queryClient} running={false} messages={messages} onCancel={onCancel} />);

    const tray = screen.getByRole("button", { name: "Inbox, 1 needs you" });
    fireEvent.click(tray);

    const panel = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-inbox-panel]");
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    const sound = screen.getByRole("switch", { name: "Sound" });
    act(() => sound.focus());
    expect(document.activeElement).toBe(sound);

    // 1) Inbox updates: a second question asked, then withdrawn.
    act(() => {
      setInboxEntries([
        createBellRequest("bell-req-1", "Approve the release?"),
        createBellRequest("bell-req-2", "Second question while reading"),
      ]);
    });
    act(() => {
      setInboxEntries([createBellRequest("bell-req-1", "Approve the release?")]);
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(document.querySelector("[data-inbox-panel]")).toBe(panel);
    expect(document.activeElement).toBe(sound);

    // 2) Real thread.runStart + stream delta + tool call while the panel is open.
    messages = [
      {
        id: "m-2",
        role: "assistant",
        content: [
          { type: "text", text: "Streaming update" },
          { type: "tool-call", toolCallId: "tc-2", toolName: "questions", args: { action: "answered_here" }, argsText: "{}" },
        ],
      },
    ];
    view.rerender(<ChatHarness gw={fake.gw} queryClient={queryClient} running messages={messages} onCancel={onCancel} />);
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(document.querySelector("[data-inbox-panel]")).toBe(panel);
    expect(document.activeElement).toBe(sound);

    // Escape closes the panel and never stops the active run.
    fireEvent.keyDown(sound, { key: "Escape" });
    await waitFor(() => expect(document.querySelector("[data-inbox-panel]")).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onCancel).not.toHaveBeenCalled();

    // After closing, a new run returns focus to the composer as before.
    view.rerender(<ChatHarness gw={fake.gw} queryClient={queryClient} running={false} messages={messages} onCancel={onCancel} />);
    act(() => screen.getByTestId("outside-button").focus());
    view.rerender(<ChatHarness gw={fake.gw} queryClient={queryClient} running messages={messages} onCancel={onCancel} />);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByPlaceholderText("Write to Mia")));
    expect(isModalOpen()).toBe(false);
  });

  it("passive hover popovers opting out with holdFocus={false} do not hold the modal signal", () => {
    render(
      <Popover open>
        <PopoverTrigger asChild>
          <button type="button">Hover target</button>
        </PopoverTrigger>
        <PopoverContent holdFocus={false}>Hover content</PopoverContent>
      </Popover>,
    );
    expect(screen.getByText("Hover content")).toBeTruthy();
    expect(isModalOpen()).toBe(false);
  });
});
