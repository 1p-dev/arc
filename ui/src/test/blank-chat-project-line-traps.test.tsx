/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AttachmentPrimitive, ComposerPrimitive, ThreadPrimitive } from "@assistant-ui/react";
import { useEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  planBlankChatDraftSwitch,
  resolveBlankChatAgentIndexAfterProjectSwitch,
  type BlankChatDraftSnapshot,
} from "@/lib/blank-chat-project-switch";
import {
  readComposerDraft,
  writeComposerDraft,
} from "@/lib/composer-drafts";
import {
  readSidebarProjectScope,
  writeSidebarProjectScope,
} from "@/lib/sidebar-project-scope";
import { writeSidebarAgentSelection } from "@/lib/sidebar-agent-scope";

const hoisted = vi.hoisted(() => ({
  mobile: false,
  stampSessionProject: vi.fn(async (_gateway: unknown, _sessionKey: string, _projectId: string) => {}),
  gatewayRequests: [] as Array<{ method: string; params: unknown }>,
  projectState: {
    enabled: true,
    ready: true,
    loading: false,
    allProjects: false,
    projects: [] as Array<{ id: string; name: string; avatar: { kind: "initials" } }>,
    lastProjectId: "project-a",
    selectedProjectId: "project-a",
    scopeProjectId: "project-a",
    pinnedProjectIds: new Set<string>(),
    setSelectedProjectId: vi.fn(),
  },
  agents: [
    { id: "main", name: "Main", isDefault: true },
    { id: "researcher", name: "Researcher" },
    { id: "writer", name: "Writer" },
    { id: "wren", name: "Wren" },
  ] as Array<{ id: string; name: string; isDefault?: boolean }>,
  projectAgentsByProject: {} as Record<string, string[]>,
  projectAgentsReady: true,
  cawMounts: 0,
  lastCawProps: null as null | {
    agentName: string;
    composerDraftId?: string;
    composerDraftSwitchKey?: number;
    composerDraftCarryOverRef?: MutableRefObject<BlankChatDraftSnapshot | null>;
    composerLiveDraftRef?: MutableRefObject<(() => BlankChatDraftSnapshot) | null>;
    composerBelowLeading?: ReactNode;
  },
  liveDraftToReport: { text: "", files: [] as File[], storageKey: "" },
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => hoisted.mobile }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => {
    const selected =
      hoisted.projectState.projects.find((p) => p.id === hoisted.projectState.lastProjectId) ?? null;
    return {
      ...hoisted.projectState,
      selectedProject: hoisted.projectState.allProjects ? null : selected,
      scopeProjectId: hoisted.projectState.allProjects ? undefined : hoisted.projectState.lastProjectId,
      setAllProjects: vi.fn(),
      setProjectPinned: vi.fn(),
      canPinProjects: true,
    };
  },
}));
vi.mock("@/monitors/projects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/projects")>()),
  DEFAULT_PROJECT_ID: "default",
  stampSessionProject: hoisted.stampSessionProject,
}));
vi.mock("@/hooks/useProjectLinks", () => ({
  useProjectScopedAgentsState: (allAgents: typeof hoisted.agents) => {
    const allowed = hoisted.projectAgentsByProject[hoisted.projectState.lastProjectId];
    const filtered = allowed
      ? allAgents.filter((a) => allowed.includes(a.id))
      : allAgents;
    return { agents: filtered, ready: hoisted.projectAgentsReady };
  },
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({ data: { agents: hoisted.agents }, loading: false, error: null }),
  useAgentList: () => hoisted.agents,
  useSessionGroup: () => null,
}));
vi.mock("@/hooks/useAgentUsage", () => ({
  useAgentUsage: () => ({ usage: {} }),
  rankAgentsByUsage: <T,>(list: T[]) => list,
  recordAgentUsage: vi.fn(),
}));
vi.mock("@/hooks/useAdoptChatProject", () => ({ useAdoptChatProject: () => {} }));
vi.mock("@/contexts/SidebarCollapseContext", () => ({
  useSidebarCollapse: () => ({ setPreviewActive: vi.fn(), overrideHidden: false }),
}));
vi.mock("@/contexts/PresentationContext", () => ({
  usePresentation: () => ({ sidebar: false, compact: false }),
}));
vi.mock("@/gateway/hooks", () => {
  const gateway = {
    status: "connected" as const,
    error: null,
    features: { methods: [], events: [] },
    onStatus: () => () => {},
    on: () => () => {},
    request: vi.fn(async (method: string, params: unknown) => {
      hoisted.gatewayRequests.push({ method, params });
      if (method === "chat.send" || method === "agent") return { ok: true, payload: { accepted: true } };
      return { ok: true, payload: {} };
    }),
  };
  return {
    useGateway: () => gateway,
    useGatewayStatus: () => ({ status: "connected" as const }),
  };
});
vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => ({
    getSessionIndexEntry: vi.fn(async () => null),
    findWorkspace: vi.fn(async () => null),
  }),
}));
vi.mock("@/components/HomeAnnouncementModal", () => ({ default: () => null }));
vi.mock("@/components/chat-home/notices/HomeNotices", () => ({ HomeNotices: () => null }));
vi.mock("@/components/PlayerOneInlineMark", () => ({ PlayerOneInlineMark: () => null }));
vi.mock("@/components/chat/NewChatAgentNote", () => ({ NewChatAgentNote: () => null }));
vi.mock("@/hooks/useChatSync", () => ({
  useChatSync: () => ({
    messages: [],
    queuedMessages: [],
    queuedCount: 0,
    isRunning: false,
    isCompacting: false,
    liveCompaction: null,
    replyStuck: false,
    sessionNotFound: false,
    damagedChat: null,
    isLoadingHistory: false,
    initialHistoryReady: true,
    seededFromRevisitCache: false,
    isQueuePaused: false,
    queuePauseReason: null,
    isQueueReconnecting: false,
    modelOverride: null,
    modelInitiatedBy: null,
    modelChosenBy: null,
    sessionThinkingLevel: null,
    sessionThinkingLevelIsOverride: null,
    sessionThinkingLevelSource: null,
    sessionRouteThinking: null,
    sessionFastMode: null,
    a2aRepliesAllowedUntil: null,
    cooldownWait: null,
    sessionModelFallback: null,
    sessionRouteDecision: null,
    sessionTemporaryFallback: null,
    sessionRepinNotice: null,
    notifyDirectSessionSettingsApplied: vi.fn(),
    sessionAccountBilling: null,
    hasMoreOlder: false,
    loadOlder: vi.fn(async () => 0),
    loadEntryWindow: vi.fn(async () => ({ state: "idle" })),
    clearEntryWindow: vi.fn(),
    sendMessage: vi.fn(async () => "accepted"),
    enqueueSessionSettingsChange: vi.fn(),
    settingsChangeMustQueue: vi.fn(() => false),
    cancelSessionSettingsChange: vi.fn(),
    removeQueuedMessage: vi.fn(),
    updateQueuedMessage: vi.fn(),
    moveQueuedMessage: vi.fn(),
    clearQueuedMessages: vi.fn(),
    editingQueuedId: null,
    startEditingQueued: vi.fn(),
    stopEditingQueued: vi.fn(),
    pauseQueue: vi.fn(),
    resumeQueue: vi.fn(),
    cancelRun: vi.fn(),
  }),
}));
vi.mock("@/contexts/ChatModelContext", async () => {
  const { chatModelContextMock } = await import("@/test/helpers/chat-model-context");
  return {
    ...chatModelContextMock(),
    useChatModelOptional: () => null,
  };
});
vi.mock("@/hooks/useSurfacePresence", () => ({ useSurfacePresence: () => {} }));
vi.mock("@/hooks/useSidekickFrontTab", () => ({ useSidekickFrontTab: () => undefined }));
vi.mock("@/hooks/useRemoteReplyWaiting", () => ({ useRemoteReplyWaiting: () => false }));
vi.mock("@/hooks/useHostedChatView", () => ({ useHostedChatView: () => null }));
vi.mock("@/hooks/useSessionSpeakers", () => ({ useSessionSpeakers: () => ({ contacts: new Map() }) }));
vi.mock("@/lib/chat-started-store", () => ({ noteChatStarted: vi.fn() }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

vi.mock("@/components/chat-artifacts/ChatArtifactWorkspace", () => ({
  default: function MockChatArtifactWorkspace(props: {
    agentName: string;
    composerDraftId?: string;
    composerDraftSwitchKey?: number;
    composerDraftCarryOverRef?: MutableRefObject<BlankChatDraftSnapshot | null>;
    composerLiveDraftRef?: MutableRefObject<(() => BlankChatDraftSnapshot) | null>;
    composerBelowLeading?: ReactNode;
    onChatStarted?: (sessionKey: string) => void;
  }) {
    useEffect(() => {
      hoisted.cawMounts += 1;
    }, []);
    useEffect(() => {
      if (!props.composerLiveDraftRef) return;
      props.composerLiveDraftRef.current = () => ({ ...hoisted.liveDraftToReport });
      return () => {
        if (props.composerLiveDraftRef) props.composerLiveDraftRef.current = null;
      };
    }, [props.composerLiveDraftRef]);
    hoisted.lastCawProps = props;
    return (
      <div data-testid="caw-probe" data-agent={props.agentName} data-draft={props.composerDraftId}>
        <button
          type="button"
          data-testid="simulate-first-send"
          onClick={() => props.onChatStarted?.(`agent:${props.agentName}:aa:new-1`)}
        >
          Send
        </button>
        {props.composerBelowLeading}
      </div>
    );
  },
}));

import { AgentRuntimeProvider } from "@/components/assistant-ui/AgentRuntimeProvider";
import { ComposerDraftPersister } from "@/components/assistant-ui/thread/composer";
import { SessionProvider } from "@/contexts/SessionContext";
import IndexPage from "@/pages/Index";

const PROJECTS = [
  { id: "project-a", name: "Harness Testing", avatar: { kind: "initials" as const } },
  { id: "project-b", name: "Operations", avatar: { kind: "initials" as const } },
  { id: "project-c", name: "Docs Only", avatar: { kind: "initials" as const } },
];

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  hoisted.mobile = false;
  hoisted.cawMounts = 0;
  hoisted.lastCawProps = null;
  hoisted.gatewayRequests = [];
  hoisted.liveDraftToReport = { text: "", files: [], storageKey: "" };
  hoisted.projectAgentsReady = true;
  hoisted.projectAgentsByProject = {
    "project-a": ["main", "researcher", "writer"],
    "project-b": ["main", "researcher", "writer"],
    "project-c": ["main", "wren"],
  };
  hoisted.projectState = {
    enabled: true,
    ready: true,
    loading: false,
    allProjects: false,
    projects: PROJECTS,
    lastProjectId: "project-a",
    selectedProjectId: "project-a",
    scopeProjectId: "project-a",
    pinnedProjectIds: new Set<string>(),
    setSelectedProjectId: vi.fn((id: string) => {
      hoisted.projectState.lastProjectId = id;
      hoisted.projectState.selectedProjectId = id;
      hoisted.projectState.scopeProjectId = id;
    }),
  };
});

afterEach(cleanup);

describe("blank-chat-project-switch pure helpers", () => {
  it("moves draft when preserving non-empty text into an empty target slot", () => {
    expect(
      planBlankChatDraftSwitch({
        preserve: true,
        previousStorageKey: "url:/chat?project=project-a",
        nextDraftId: "url:/chat?project=project-b",
        liveText: "Hello",
        hasAttachments: false,
        nextDraftExists: false,
      }),
    ).toEqual({
      kind: "move",
      removeKey: "url:/chat?project=project-a",
      storageKey: "url:/chat?project=project-b",
      writeText: "Hello",
    });
  });

  it("keeps source key and avoids overwriting when the target slot already has a waiting draft", () => {
    expect(
      planBlankChatDraftSwitch({
        preserve: true,
        previousStorageKey: "url:/chat?project=project-a",
        nextDraftId: "url:/chat?project=project-b",
        liveText: "Hello",
        hasAttachments: false,
        nextDraftExists: true,
      }),
    ).toEqual({
      kind: "keep-source-key",
      storageKey: "url:/chat?project=project-a",
    });
  });

  it("swaps normally when composer is empty or switch was not from the project line", () => {
    expect(
      planBlankChatDraftSwitch({
        preserve: true,
        previousStorageKey: "url:/chat?project=project-a",
        nextDraftId: "url:/chat?project=project-b",
        liveText: "",
        hasAttachments: false,
        nextDraftExists: true,
      }),
    ).toEqual({ kind: "swap", storageKey: "url:/chat?project=project-b", restoreSaved: true });

    expect(
      planBlankChatDraftSwitch({
        preserve: false,
        previousStorageKey: "url:/chat?project=project-a",
        nextDraftId: "url:/chat?project=project-b",
        liveText: "Hello",
        hasAttachments: false,
        nextDraftExists: false,
      }),
    ).toEqual({ kind: "swap", storageKey: "url:/chat?project=project-b", restoreSaved: true });
  });

  it("keeps the pinned agent when listed, else falls back to main or first agent", () => {
    expect(
      resolveBlankChatAgentIndexAfterProjectSwitch(
        [{ id: "wren" }, { id: "researcher" }],
        "researcher",
      ),
    ).toBe(1);
    expect(
      resolveBlankChatAgentIndexAfterProjectSwitch(
        [{ id: "wren" }, { id: "main" }],
        "researcher",
      ),
    ).toBe(1);
    expect(
      resolveBlankChatAgentIndexAfterProjectSwitch(
        [{ id: "wren" }, { id: "dina" }],
        "researcher",
      ),
    ).toBe(0);
  });
});

describe("Trap 1: ComposerDraftPersister preserves typed words and attached files without clobbering waiting drafts", () => {
  function DraftHarness({
    initialDraftId = "url:/chat?project=project-a",
    carryOverRef,
  }: {
    initialDraftId?: string;
    carryOverRef?: MutableRefObject<BlankChatDraftSnapshot | null>;
  }) {
    const [draftId, setDraftId] = useState(initialDraftId);
    const [switchKey, setSwitchKey] = useState(0);
    const [remountKey, setRemountKey] = useState(0);
    const discardRef = useRef<((discardedText?: string) => void) | null>(null);
    const liveRef = useRef<(() => BlankChatDraftSnapshot) | null>(null);

    return (
      <MemoryRouter>
        <SessionProvider>
          <AgentRuntimeProvider key={remountKey} agentName="main" composerDraftId={draftId}>
            <ThreadPrimitive.Root>
              <ComposerPrimitive.Root
                onSubmit={() => {
                  discardRef.current?.();
                }}
              >
                <ComposerDraftPersister
                  draftId={draftId}
                  discardRef={discardRef}
                  preserveSwitchKey={switchKey}
                  carryOverRef={carryOverRef}
                  liveDraftRef={liveRef}
                />
                <ComposerPrimitive.Input data-testid="composer-input" />
                <ComposerPrimitive.Attachments
                  components={{
                    File: () => (
                      <span data-testid="attachment-chip">
                        <AttachmentPrimitive.Name />
                      </span>
                    ),
                  }}
                />
                <button
                  type="button"
                  data-testid="switch-via-line"
                  onClick={() => {
                    setSwitchKey((k) => k + 1);
                    setDraftId("url:/chat?project=project-b");
                  }}
                >
                  Switch via line
                </button>
                <button
                  type="button"
                  data-testid="switch-via-sidebar"
                  onClick={() => {
                    setDraftId("url:/chat?project=project-b");
                  }}
                >
                  Switch via sidebar
                </button>
                <button
                  type="button"
                  data-testid="discard-send"
                  onClick={() => {
                    discardRef.current?.();
                  }}
                >
                  Discard
                </button>
                <button
                  type="button"
                  data-testid="attach-file"
                  onClick={() => {
                    const input = document.querySelector<HTMLInputElement>("[data-testid=file-input]");
                    input?.click();
                  }}
                >
                  Attach
                </button>
                <ComposerPrimitive.AddAttachment asChild>
                  <button type="button" data-testid="add-attachment-btn">Add</button>
                </ComposerPrimitive.AddAttachment>
                <button
                  type="button"
                  data-testid="remount-with-carry"
                  onClick={() => {
                    const snap = liveRef.current?.();
                    if (carryOverRef && snap) carryOverRef.current = snap;
                    setDraftId("url:/chat/wren?project=project-c");
                    setRemountKey((k) => k + 1);
                  }}
                >
                  Remount
                </button>
              </ComposerPrimitive.Root>
            </ThreadPrimitive.Root>
          </AgentRuntimeProvider>
        </SessionProvider>
      </MemoryRouter>
    );
  }

  it("keeps typed words and moves draft storage cleanly when target project has no waiting draft", () => {
    render(<DraftHarness />);
    const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Keep these words" } });
    expect(input.value).toBe("Keep these words");

    fireEvent.click(screen.getByTestId("switch-via-line"));

    expect(input.value).toBe("Keep these words");
    expect(readComposerDraft("url:/chat?project=project-a")).toBeNull();
    expect(readComposerDraft("url:/chat?project=project-b")).toBe("Keep these words");
  });

  it("keeps typed words without overwriting a draft already waiting for the target project, and discards only the carried slot on send", () => {
    writeComposerDraft("url:/chat?project=project-b", "Waiting draft for Operations");
    render(<DraftHarness />);
    const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Active draft from Harness" } });

    fireEvent.click(screen.getByTestId("switch-via-line"));

    expect(input.value).toBe("Active draft from Harness");
    // Target project's waiting draft is NOT overwritten.
    expect(readComposerDraft("url:/chat?project=project-b")).toBe("Waiting draft for Operations");
    expect(readComposerDraft("url:/chat?project=project-a")).toBe("Active draft from Harness");

    // Sending discards only the active carried key, preserving project-b's waiting draft.
    fireEvent.click(screen.getByTestId("discard-send"));
    expect(readComposerDraft("url:/chat?project=project-a")).toBeNull();
    expect(readComposerDraft("url:/chat?project=project-b")).toBe("Waiting draft for Operations");
  });

  it("loads the target project's waiting draft when the box is empty and has no attachments", async () => {
    writeComposerDraft("url:/chat?project=project-b", "Waiting draft for Operations");
    render(<DraftHarness />);
    const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    expect(input.value).toBe("");

    fireEvent.click(screen.getByTestId("switch-via-line"));

    await waitFor(() => expect(input.value).toBe("Waiting draft for Operations"));
  });

  it("swaps drafts normally when switching via the sidebar (not via the new-chat project line)", async () => {
    writeComposerDraft("url:/chat?project=project-b", "Sidebar target draft");
    render(<DraftHarness />);
    const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Old project words" } });

    fireEvent.click(screen.getByTestId("switch-via-sidebar"));

    await waitFor(() => expect(input.value).toBe("Sidebar target draft"));
    expect(readComposerDraft("url:/chat?project=project-a")).toBe("Old project words");
  });

  it("carries typed text across an agent-fallback remount without clobbering a waiting target draft", async () => {
    writeComposerDraft("url:/chat/wren?project=project-c", "Waiting for Wren");
    const carryRef: MutableRefObject<BlankChatDraftSnapshot | null> = { current: null };
    render(<DraftHarness carryOverRef={carryRef} />);
    const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Carried across remount" } });

    fireEvent.click(screen.getByTestId("remount-with-carry"));

    await waitFor(() =>
      expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe(
        "Carried across remount",
      ),
    );
    expect(readComposerDraft("url:/chat/wren?project=project-c")).toBe("Waiting for Wren");
    expect(readComposerDraft("url:/chat?project=project-a")).toBe("Carried across remount");
  });
});

describe("First message stamp lands in the newly picked project", () => {
  it("stamps the newly selected scopeProjectId when sending after picking a project", async () => {
    function StampHarness() {
      const [, forceRender] = useState(0);
      return (
        <MemoryRouter>
          <SessionProvider>
            <AgentRuntimeProvider agentName="main">
              <ThreadPrimitive.Root>
                <ComposerPrimitive.Root>
                  <ComposerPrimitive.Input data-testid="stamp-input" submitOnEnter />
                  <ComposerPrimitive.Send data-testid="stamp-send">Send</ComposerPrimitive.Send>
                </ComposerPrimitive.Root>
              </ThreadPrimitive.Root>
              <button
                type="button"
                data-testid="pick-project-b"
                onClick={() => {
                  hoisted.projectState.setSelectedProjectId("project-b");
                  forceRender((n) => n + 1);
                }}
              >
                Pick B
              </button>
            </AgentRuntimeProvider>
          </SessionProvider>
        </MemoryRouter>
      );
    }

    render(<StampHarness />);
    fireEvent.click(screen.getByTestId("pick-project-b"));
    const input = screen.getByTestId("stamp-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Land in Operations" } });
    fireEvent.click(screen.getByTestId("stamp-send"));

    await waitFor(() => expect(hoisted.stampSessionProject).toHaveBeenCalledTimes(1));
    expect(hoisted.stampSessionProject.mock.calls[0][2]).toBe("project-b");
  });
});

describe("Trap 2 & line visibility in Index: project line, agent preservation, and fallback", () => {
  function mountIndex(initialPath: string) {
    let rerenderWrapper: (() => void) | null = null;
    hoisted.projectState.setSelectedProjectId = vi.fn((id: string) => {
      hoisted.projectState.lastProjectId = id;
      hoisted.projectState.selectedProjectId = id;
      hoisted.projectState.scopeProjectId = id;
      rerenderWrapper?.();
    });
    function StatefulWrapper() {
      const [, setTick] = useState(0);
      rerenderWrapper = () => setTick((t) => t + 1);
      return (
        <MemoryRouter initialEntries={[initialPath]}>
          <SessionProvider>
            <Routes>
              <Route path="/" element={<IndexPage />} />
              <Route path="/chat" element={<IndexPage />} />
              <Route path="/chat/*" element={<IndexPage />} />
            </Routes>
          </SessionProvider>
        </MemoryRouter>
      );
    }
    return render(<StatefulWrapper />);
  }

  it.each(["/", "/chat", "/chat/researcher"])(
    "keeps the agent being written to on %s when the newly picked project lists it, without remounting or narrowing the sidebar",
    async (route) => {
      if (route !== "/chat/researcher") {
        writeSidebarAgentSelection("project-a", "researcher");
      }
      // Target project has a DIFFERENT remembered sidebar agent; picking on the
      // new-chat line must NOT hijack the composer onto Writer.
      writeSidebarAgentSelection("project-b", "writer");

      mountIndex(route);

      const probe = screen.getByTestId("caw-probe");
      expect(probe).toHaveAttribute("data-agent", "researcher");
      expect(hoisted.cawMounts).toBe(1);

      const line = screen.getByRole("button", { name: /New chat in Harness Testing/i });
      fireEvent.click(line);
      // Menu has no "All projects" row.
      expect(screen.queryByRole("button", { name: "All projects" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Operations" }));

      expect(hoisted.projectState.setSelectedProjectId).toHaveBeenCalledWith("project-b");
      // Sidebar stays on "All".
      expect(readSidebarProjectScope()).toBe("all");
      // Line stays and names the new project.
      expect(screen.getByRole("button", { name: /New chat in Operations/i })).toBeInTheDocument();
      // Same agent, zero remounts.
      expect(screen.getByTestId("caw-probe")).toHaveAttribute("data-agent", "researcher");
      expect(hoisted.cawMounts).toBe(1);
    },
  );

  it("keeps the route agent on /chat/<agent> even when the new project does not list it", () => {
    mountIndex("/chat/researcher");
    expect(screen.getByTestId("caw-probe")).toHaveAttribute("data-agent", "researcher");
    expect(hoisted.cawMounts).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: /New chat in Harness Testing/i }));
    fireEvent.click(screen.getByRole("button", { name: "Docs Only" }));

    expect(screen.getByTestId("caw-probe")).toHaveAttribute("data-agent", "researcher");
    expect(hoisted.cawMounts).toBe(1);
  });

  it("falls back to main on / when the new project does not list the previous agent, carrying live draft + files across the remount", () => {
    writeSidebarAgentSelection("project-a", "researcher");
    const file = new File(["pdf"], "brief.pdf", { type: "application/pdf" });
    hoisted.liveDraftToReport = {
      text: "Carry me to Docs Only",
      files: [file],
      storageKey: "url:/chat/researcher?project=project-a",
    };

    mountIndex("/");
    expect(screen.getByTestId("caw-probe")).toHaveAttribute("data-agent", "researcher");

    fireEvent.click(screen.getByRole("button", { name: /New chat in Harness Testing/i }));
    fireEvent.click(screen.getByRole("button", { name: "Docs Only" }));

    expect(screen.getByTestId("caw-probe")).toHaveAttribute("data-agent", "main");
    expect(hoisted.lastCawProps?.composerDraftCarryOverRef?.current).toEqual({
      text: "Carry me to Docs Only",
      files: [file],
      storageKey: "url:/chat/researcher?project=project-a",
    });
  });

  it("hides the line with a single project, when narrowed to a project, and once the first message is sent", () => {
    // 1. Single project -> hidden.
    hoisted.projectState.projects = [PROJECTS[0]];
    const first = mountIndex("/");
    expect(document.querySelector("[data-new-chat-project-line]")).toBeNull();
    first.unmount();

    // 2. Narrowed to a project -> hidden.
    hoisted.projectState.projects = PROJECTS;
    writeSidebarProjectScope("project");
    const second = mountIndex("/");
    expect(document.querySelector("[data-new-chat-project-line]")).toBeNull();
    second.unmount();

    // 3. Untouched with >1 project -> shown, then disappears once first message is sent.
    localStorage.clear();
    mountIndex("/");
    expect(document.querySelector("[data-new-chat-project-line]")).not.toBeNull();
    fireEvent.click(screen.getByTestId("simulate-first-send"));
    expect(document.querySelector("[data-new-chat-project-line]")).toBeNull();
  });
});
