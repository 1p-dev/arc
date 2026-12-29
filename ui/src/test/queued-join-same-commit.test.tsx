/** @vitest-environment jsdom */

/**
 * A joining queued message must leave the queue panel in the exact same React commit that its bubble mounts in the
 * thread. `useChatSync` learns of the durable transcript row first (Commit 1), while `@assistant-ui/store` publishes
 * the new message list to `ThreadMessageList` one MessageChannel macrotask later (Commit 2). Holding the joining row
 * until `@assistant-ui/store` holds the bubble prevents the queue from closing one or two frames ahead of the bubble.
 */
import { type ComponentProps, Profiler, type ReactNode } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessagePrimitive } from "@assistant-ui/react";
import type { QueuedChatMessagePreview } from "@/hooks/useChatSync";
import type { RawChatMessage } from "@/lib/message-converter";

const runtimeProviderCalls = vi.hoisted(() => [] as Array<{ runtime: unknown; children: ReactNode }>);

vi.mock("@assistant-ui/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@assistant-ui/react")>();
  const RealProvider = actual.AssistantRuntimeProvider;
  function SpyAssistantRuntimeProvider(props: ComponentProps<typeof RealProvider>) {
    runtimeProviderCalls.push({ runtime: props.runtime, children: props.children });
    return <RealProvider {...props} />;
  }
  return { ...actual, AssistantRuntimeProvider: SpyAssistantRuntimeProvider };
});

const SESSION_KEY = "agent:main:queued-join-sync";
const QUEUED_ID = "queued-1";
const QUEUED_TEXT = "Can you also check Friday's card payments?";

type SyncSnapshot = {
  messages: RawChatMessage[];
  queuedMessages: QueuedChatMessagePreview[];
  awaitingBubbleItems: QueuedChatMessagePreview[];
};

const syncState = vi.hoisted(() => {
  let snapshot: SyncSnapshot = { messages: [], queuedMessages: [], awaitingBubbleItems: [] };
  const listeners = new Set<() => void>();
  return {
    get: () => snapshot,
    set(next: SyncSnapshot) {
      snapshot = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

vi.mock("@/hooks/useChatSync", async () => {
  const { useSyncExternalStore: useStore } = await import("react");
  return {
    useChatSync: () => {
      const snap = useStore(syncState.subscribe, syncState.get);
      return {
        messages: snap.messages,
        queuedMessages: snap.queuedMessages,
        queuedCount: snap.queuedMessages.length,
        awaitingBubbleItems: snap.awaitingBubbleItems,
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
        sessionModelFallback: null,
        sessionRouteDecision: null,
        sessionTemporaryFallback: null,
        sessionRepinNotice: null,
        cooldownWait: null,
        notifyDirectSessionSettingsApplied: () => {},
        sessionAccountBilling: [],
        hasMoreOlder: false,
        loadOlder: async () => 0,
        loadEntryWindow: async () => ({ state: "unindexed", reason: "history_unavailable" }),
        clearEntryWindow: () => {},
        sendMessage: async () => undefined,
        enqueueSessionSettingsChange: () => false,
        settingsChangeMustQueue: () => null,
        cancelSessionSettingsChange: () => false,
        removeQueuedMessage: () => {},
        updateQueuedMessage: async () => true,
        moveQueuedMessage: () => {},
        clearQueuedMessages: () => {},
        editingQueuedId: null,
        startEditingQueued: () => {},
        stopEditingQueued: () => {},
        pauseQueue: () => {},
        resumeQueue: () => {},
        cancelRun: async () => {},
      };
    },
  };
});

const mockedDeps = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    request: vi.fn().mockResolvedValue({ ok: true, payload: {} }),
    onStatus: () => () => {},
    on: () => () => {},
  },
  session: { setChatActive: vi.fn() },
  project: { enabled: false, allProjects: false, scopeProjectId: undefined },
  agents: [] as never[],
}));

vi.mock("@/contexts/SessionContext", () => ({
  parseAgentIdFromKey: (key: string) => key.split(":")[1] ?? null,
  useSession: () => mockedDeps.session,
}));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mockedDeps.gateway,
}));
vi.mock("@/contexts/ChatModelContext", async () =>
  (await import("@/test/helpers/chat-model-context")).chatModelContextMock(),
);
vi.mock("@/hooks/useAgentUsage", () => ({ recordAgentUsage: vi.fn() }));
vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/useSurfacePresence", () => ({ useSurfacePresence: () => undefined }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => mockedDeps.project,
}));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => mockedDeps.agents }));
vi.mock("@/monitors/projects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/projects")>()),
  DEFAULT_PROJECT_ID: "default",
  stampSessionProject: vi.fn(),
}));
vi.mock("@/contexts/VoiceSendContext", () => ({
  VoiceSendProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

import { AgentRuntimeProvider, useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { ThreadMessageList } from "@/components/assistant-ui/thread/ThreadMessageList";

function UserRow() {
  return (
    <div data-thread-bubble="user">
      <MessagePrimitive.Parts />
    </div>
  );
}

function AssistantRow() {
  return (
    <div data-thread-bubble="assistant">
      <MessagePrimitive.Parts />
    </div>
  );
}

function SystemRow() {
  return <div data-thread-bubble="system" />;
}

const ROW_COMPONENTS = {
  UserMessage: UserRow,
  AssistantMessage: AssistantRow,
  SystemMessage: SystemRow,
};

function QueueReadout() {
  const { queuedMessages, queuedCount } = useChatComposer();
  return (
    <div data-queue-count={queuedCount}>
      {queuedMessages.map((row) => (
        <span key={row.id} data-queue-row={row.id}>
          {row.kind === "message" ? (typeof row.preview.content === "string" ? row.preview.content : "") : ""}
        </span>
      ))}
    </div>
  );
}

const QUEUED_PREVIEW: QueuedChatMessagePreview = {
  id: QUEUED_ID,
  kind: "message",
  state: "read",
  status: "delivering",
  agentRead: true,
  editable: false,
  cancellable: false,
  preview: { role: "user", content: QUEUED_TEXT, createdAt: new Date(1) },
};

const PRIOR_MESSAGE: RawChatMessage = {
  role: "user",
  content: "Earlier question",
  messageId: "row-1",
  transcriptSeqs: [1],
  createdAt: new Date(1),
};

const JOINED_MESSAGE: RawChatMessage = {
  role: "user",
  content: QUEUED_TEXT,
  messageId: "row-2",
  clientId: QUEUED_ID,
  transcriptSeqs: [2],
  createdAt: new Date(2),
};

type CommitShot = { queueCount: number; hasQueueRow: boolean; hasBubble: boolean };

function takeShot(root: HTMLElement): CommitShot {
  const queueEl = root.querySelector("[data-queue-count]");
  const queueCount = Number(queueEl?.getAttribute("data-queue-count") ?? -1);
  const hasQueueRow = root.querySelector(`[data-queue-row="${QUEUED_ID}"]`) !== null;
  const hasBubble = [...root.querySelectorAll("[data-thread-bubble='user']")].some((el) =>
    el.textContent?.includes(QUEUED_TEXT),
  );
  return { queueCount, hasQueueRow, hasBubble };
}

afterEach(() => {
  cleanup();
  runtimeProviderCalls.length = 0;
  syncState.set({ messages: [], queuedMessages: [], awaitingBubbleItems: [] });
});

describe("queued message join hand-off", () => {
  it("keeps the joining row in the composer until @assistant-ui/store mounts its bubble in the same commit", async () => {
    syncState.set({
      messages: [PRIOR_MESSAGE],
      queuedMessages: [QUEUED_PREVIEW],
      awaitingBubbleItems: [],
    });

    const shots: CommitShot[] = [];
    const { container } = render(
      <Profiler id="queued-join" onRender={() => shots.push(takeShot(document.body))}>
        <MemoryRouter initialEntries={[`/chat/${encodeURIComponent(SESSION_KEY)}`]}>
          <AgentRuntimeProvider agentName="main" sessionKey={SESSION_KEY}>
            <ThreadMessageList components={ROW_COMPONENTS} />
            <QueueReadout />
          </AgentRuntimeProvider>
        </MemoryRouter>
      </Profiler>,
    );

    await waitFor(() => {
      expect(takeShot(container)).toEqual({ queueCount: 1, hasQueueRow: true, hasBubble: false });
    });
    shots.length = 0;

    // Commit 1: useChatSync receives the durable echo and hands the joining item to awaitingBubbleItems.
    // @assistant-ui/store has not published the new message list to ThreadMessageList yet.
    act(() => {
      syncState.set({
        messages: [PRIOR_MESSAGE, JOINED_MESSAGE],
        queuedMessages: [],
        awaitingBubbleItems: [QUEUED_PREVIEW],
      });
    });

    await waitFor(() => {
      expect(takeShot(container)).toEqual({ queueCount: 0, hasQueueRow: false, hasBubble: true });
    });

    // Never drop the queued row in an earlier commit while the bubble is not mounted yet.
    expect(shots.length).toBeGreaterThan(0);
    for (const shot of shots) {
      expect(shot.hasQueueRow || shot.hasBubble).toBe(true);
    }
    expect(shots.at(-1)).toEqual({ queueCount: 0, hasQueueRow: false, hasBubble: true });
  });

  it("does not hold an awaiting row whose bubble is outside the rendered thread slice", async () => {
    syncState.set({
      messages: [PRIOR_MESSAGE],
      queuedMessages: [],
      awaitingBubbleItems: [QUEUED_PREVIEW],
    });

    const { container } = render(
      <MemoryRouter initialEntries={[`/chat/${encodeURIComponent(SESSION_KEY)}`]}>
        <AgentRuntimeProvider agentName="main" sessionKey={SESSION_KEY}>
          <ThreadMessageList components={ROW_COMPONENTS} />
          <QueueReadout />
        </AgentRuntimeProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(takeShot(container)).toEqual({ queueCount: 0, hasQueueRow: false, hasBubble: false });
    });
  });

  it("keeps AssistantRuntimeProvider children referentially stable across streaming updates", async () => {
    const reply = (text: string): RawChatMessage => ({
      role: "assistant",
      content: text,
      messageId: "reply-1",
      transcriptSeqs: [2],
      createdAt: new Date(2),
    });

    syncState.set({
      messages: [PRIOR_MESSAGE, reply("One")],
      queuedMessages: [],
      awaitingBubbleItems: [],
    });

    const stableChildren = (
      <>
        <ThreadMessageList components={ROW_COMPONENTS} />
        <QueueReadout />
      </>
    );

    const { container } = render(
      <MemoryRouter initialEntries={[`/chat/${encodeURIComponent(SESSION_KEY)}`]}>
        <AgentRuntimeProvider agentName="main" sessionKey={SESSION_KEY}>
          {stableChildren}
        </AgentRuntimeProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(container.textContent).toContain("One");
    });

    const baseline = runtimeProviderCalls.at(-1);
    expect(baseline).toBeDefined();
    if (!baseline) return;
    runtimeProviderCalls.length = 0;

    for (const chunk of ["One two", "One two three", "One two three four"]) {
      act(() => {
        syncState.set({
          messages: [PRIOR_MESSAGE, reply(chunk)],
          queuedMessages: [],
          awaitingBubbleItems: [],
        });
      });
    }

    await waitFor(() => {
      expect(container.textContent).toContain("One two three four");
    });

    expect(runtimeProviderCalls.length).toBeGreaterThanOrEqual(3);
    for (const call of runtimeProviderCalls) {
      expect(call.runtime).toBe(baseline.runtime);
      expect(call.children).toBe(baseline.children);
    }
  });
});
