/** @vitest-environment jsdom */

// Covers the "open chat" notification kickoff landing exactly once.
//
// Two independent guards have to hold, and they fail in opposite directions:
//
//  - Fire too often: a kickoff prompt that is queued but not yet delivered
//    never enters the timeline, so a transcript-only emptiness test reads the
//    chat as empty and re-sends on every reload, stacking one queue row per
//    reload. `onlyWhenEmpty` must therefore count the browser outbox too.
//  - Fire not at all: Index strips `kickoff` from history state as soon as it
//    reads it (the state survives reloads and the kickoff URL is already the
//    final session path, so nothing else sheds it). If that rewrite changed
//    the identity of `autoSendMessage`, this provider's effect cleanup would
//    clear the armed 150ms timer and the latched consumed-ref would swallow
//    the retry -- the send would vanish silently. Index latches the resolved
//    object per path to keep the identity stable; these tests pin the
//    behaviour that latch exists to protect.

import { type ReactNode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: { request: vi.fn() },
  runtimeOptions: null as null | { onNew?: (message: unknown) => Promise<void> },
  sendMessage: vi.fn(),
  setChatActive: vi.fn(),
  chatSyncOverrides: {} as Record<string, unknown>,
  project: {
    enabled: false,
    allProjects: false,
    scopeProjectId: undefined as string | undefined,
  },
  stampSessionProject: vi.fn(),
}));

vi.mock("@assistant-ui/react", () => ({
  AssistantRuntimeProvider: ({ children }: { children: ReactNode }) => children,
  useExternalStoreRuntime: (options: { onNew?: (message: unknown) => Promise<void> }) => {
    state.runtimeOptions = options;
    return { thread: { composer: { addAttachment: vi.fn(), setText: vi.fn() } } };
  },
}));

vi.mock("@/contexts/SessionContext", () => ({
  parseAgentIdFromKey: () => "delivery-guide",
  useSession: () => ({ setChatActive: state.setChatActive }),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@/hooks/useAgentUsage", () => ({ recordAgentUsage: vi.fn() }));
vi.mock("@/contexts/VoiceSendContext", () => ({
  VoiceSendProvider: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@/hooks/useChatSync", () => ({
  useChatSync: () => ({
    messages: [],
    queuedMessages: [],
    queuedCount: 0,
    isRunning: false,
    isLoadingHistory: false,
    initialHistoryReady: true,
    isQueuePaused: false,
    modelOverride: null,
    sessionThinkingLevel: null,
    sessionThinkingLevelIsOverride: null,
    sessionFastMode: null,
    sessionModelFallback: null,
    hasMoreOlder: false,
    loadOlder: vi.fn().mockResolvedValue(false),
    sendMessage: state.sendMessage,
    enqueueSessionSettingsChange: vi.fn(),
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
    ...state.chatSyncOverrides,
  }),
}));

vi.mock("@/lib/message-converter", () => ({ convertToThreadMessages: () => [] }));
vi.mock("@/lib/chat-attachment-adapter", () => ({ ChatAttachmentAdapter: class {} }));
vi.mock("@/lib/chat-attachment-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-attachment-store")>()),
  buildSignedWorkspaceFileUrl: vi.fn(),
  uploadChatAttachment: vi.fn(),
}));

vi.mock("@/contexts/ChatModelContext", async () =>
  (await import("@/test/helpers/chat-model-context")).chatModelContextMock(),
);

vi.mock("@/contexts/AudioRecordingContext", () => ({
  AudioRecordingProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/useSurfacePresence", () => ({ useSurfacePresence: () => undefined }));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => state.project }));
// The provider asks the roster whether the chat's agent runs elsewhere.
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));
vi.mock("@/monitors/projects", () => ({
  DEFAULT_PROJECT_ID: "default",
  stampSessionProject: state.stampSessionProject,
}));

import { AgentRuntimeProvider } from "@/components/assistant-ui/AgentRuntimeProvider";
import { resolveChatKickoffAutoSend } from "@/lib/chatKickoff";

const SESSION_KEY = "agent:delivery-guide:aa:fd913e4b-58d9-49ba-8b15-b5b36dffcd63";

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  state.runtimeOptions = null;
  state.chatSyncOverrides = {};
  state.sendMessage.mockResolvedValue(undefined);
  state.stampSessionProject.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

/** The armed auto-send window; the provider fires 150ms after it settles. */
async function runAutoSendWindow() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
}

describe("kickoff auto-send emptiness", () => {
  it("sends the kickoff on a genuinely empty chat", async () => {
    const autoSend = resolveChatKickoffAutoSend({ kickoff: { text: "Explain delivery." } });
    render(
      <AgentRuntimeProvider
        agentName="delivery-guide"
        sessionKey={SESSION_KEY}
        autoSendMessage={autoSend}
      >
        <div />
      </AgentRuntimeProvider>,
    );
    await runAutoSendWindow();

    expect(state.sendMessage).toHaveBeenCalledTimes(1);
    expect(state.sendMessage.mock.calls[0]?.[0]).toBe("Explain delivery.");
  });

  it("sends the skills a kickoff starts with as the first send's sessionOverrides", async () => {
    const autoSend = resolveChatKickoffAutoSend({
      kickoff: { text: "Help me set up a decision model.", skills: ["decision-provider-setup"] },
    });
    render(
      <AgentRuntimeProvider
        agentName="delivery-guide"
        sessionKey={SESSION_KEY}
        autoSendMessage={autoSend}
      >
        <div />
      </AgentRuntimeProvider>,
    );
    await runAutoSendWindow();

    expect(state.sendMessage).toHaveBeenCalledTimes(1);
    const [text, , , displayText, options] = state.sendMessage.mock.calls[0] ?? [];
    expect(text).toBe("Help me set up a decision model.");
    expect(displayText).toBe("Help me set up a decision model.");
    expect(options).toEqual(
      expect.objectContaining({ sessionOverrides: { skills: ["decision-provider-setup"] } }),
    );
  });

  it("does not re-send when the prompt is already sitting undelivered in the queue", async () => {
    // The reload case: nothing was ever delivered, so the transcript is still
    // empty, but this prompt is already queued. Counting only transcript rows
    // here is what stacked one row per reload.
    state.chatSyncOverrides = {
      queuedCount: 1,
      queuedMessages: [{ id: "kickoff-row", text: "Explain delivery.", status: "delivering" }],
    };
    const autoSend = resolveChatKickoffAutoSend({ kickoff: { text: "Explain delivery." } });
    render(
      <AgentRuntimeProvider
        agentName="delivery-guide"
        sessionKey={SESSION_KEY}
        autoSendMessage={autoSend}
      >
        <div />
      </AgentRuntimeProvider>,
    );
    await runAutoSendWindow();

    expect(state.sendMessage).not.toHaveBeenCalled();
  });

  it("does not re-send once the kickoff has become a durable transcript row", async () => {
    state.chatSyncOverrides = {
      messages: [{ role: "user", content: "Explain delivery.", messageId: "durable-1" }],
    };
    const autoSend = resolveChatKickoffAutoSend({ kickoff: { text: "Explain delivery." } });
    render(
      <AgentRuntimeProvider
        agentName="delivery-guide"
        sessionKey={SESSION_KEY}
        autoSendMessage={autoSend}
      >
        <div />
      </AgentRuntimeProvider>,
    );
    await runAutoSendWindow();

    expect(state.sendMessage).not.toHaveBeenCalled();
  });
});

describe("kickoff auto-send survives the history-state rewrite", () => {
  it("still fires when the same latched object is re-rendered mid-window", async () => {
    // Index strips `kickoff` from history state immediately, which re-renders
    // this provider before the 150ms timer elapses. Because Index latches the
    // resolved object, the identity is unchanged and the armed timer lives.
    const latched = resolveChatKickoffAutoSend({ kickoff: { text: "Explain delivery." } });
    const view = render(
      <AgentRuntimeProvider
        agentName="delivery-guide"
        sessionKey={SESSION_KEY}
        autoSendMessage={latched}
      >
        <div />
      </AgentRuntimeProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    // The rewrite lands: same URL, kickoff gone from state, same latched value.
    view.rerender(
      <AgentRuntimeProvider
        agentName="delivery-guide"
        sessionKey={SESSION_KEY}
        autoSendMessage={latched}
      >
        <div />
      </AgentRuntimeProvider>,
    );
    await runAutoSendWindow();

    expect(state.sendMessage).toHaveBeenCalledTimes(1);
    expect(state.sendMessage.mock.calls[0]?.[0]).toBe("Explain delivery.");
  });

  it("fires exactly once across repeated identical re-renders", async () => {
    const latched = resolveChatKickoffAutoSend({ kickoff: { text: "Explain delivery." } });
    const view = render(
      <AgentRuntimeProvider
        agentName="delivery-guide"
        sessionKey={SESSION_KEY}
        autoSendMessage={latched}
      >
        <div />
      </AgentRuntimeProvider>,
    );
    await runAutoSendWindow();
    for (let i = 0; i < 3; i += 1) {
      view.rerender(
        <AgentRuntimeProvider
          agentName="delivery-guide"
          sessionKey={SESSION_KEY}
          autoSendMessage={latched}
        >
          <div />
        </AgentRuntimeProvider>,
      );
      await runAutoSendWindow();
    }

    expect(state.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe("kickoff auto-send onAccepted callback", () => {
  it("calls onAccepted with the session key once the first send resolves as accepted", async () => {
    const onAccepted = vi.fn();
    const autoSend = {
      ...resolveChatKickoffAutoSend({ kickoff: { text: "Check my email please" } })!,
      onAccepted,
    };
    render(
      <AgentRuntimeProvider
        agentName="main"
        sessionKey={SESSION_KEY}
        autoSendMessage={autoSend}
      >
        <div />
      </AgentRuntimeProvider>,
    );
    await runAutoSendWindow();

    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(onAccepted).toHaveBeenCalledWith(SESSION_KEY);
  });

  it("does not call onAccepted and calls onRefused when the send is refused or rejects pre-accept", async () => {
    const onRefusedAccepted = vi.fn();
    const onRefused = vi.fn();
    state.sendMessage.mockResolvedValueOnce("refused");
    render(
      <AgentRuntimeProvider
        agentName="main"
        sessionKey={SESSION_KEY}
        autoSendMessage={{
          ...resolveChatKickoffAutoSend({ kickoff: { text: "Check my email please" } })!,
          onAccepted: onRefusedAccepted,
          onRefused,
        }}
      >
        <div />
      </AgentRuntimeProvider>,
    );
    await runAutoSendWindow();
    expect(state.sendMessage).toHaveBeenCalledTimes(1);
    expect(onRefusedAccepted).not.toHaveBeenCalled();
    expect(onRefused).toHaveBeenCalledTimes(1);

    cleanup();
    const onRejectedAccepted = vi.fn();
    const onRejected = vi.fn();
    state.sendMessage.mockRejectedValueOnce(new Error("offline"));
    render(
      <AgentRuntimeProvider
        agentName="main"
        sessionKey={SESSION_KEY}
        autoSendMessage={{
          ...resolveChatKickoffAutoSend({ kickoff: { text: "Check my email please" } })!,
          onAccepted: onRejectedAccepted,
          onRefused: onRejected,
        }}
      >
        <div />
      </AgentRuntimeProvider>,
    );
    await runAutoSendWindow();
    expect(state.sendMessage).toHaveBeenCalledTimes(2);
    expect(onRejectedAccepted).not.toHaveBeenCalled();
    expect(onRejected).toHaveBeenCalledTimes(1);
  });

  it("does not drop auto-send when effectiveKey changes inside the 150ms window", async () => {
    const SECOND_KEY = "agent:main:aa:22222222-2222-4222-8222-222222222222";
    const onAccepted = vi.fn();
    const autoSend = {
      ...resolveChatKickoffAutoSend({ kickoff: { text: "Check my email please" } })!,
      onAccepted,
    };
    const kickoffView = render(
      <AgentRuntimeProvider
        agentName="main"
        sessionKey={SESSION_KEY}
        autoSendMessage={autoSend}
      >
        <div />
      </AgentRuntimeProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    kickoffView.rerender(
      <AgentRuntimeProvider
        agentName="main"
        sessionKey={SECOND_KEY}
        autoSendMessage={autoSend}
      >
        <div />
      </AgentRuntimeProvider>,
    );
    await runAutoSendWindow();
    expect(state.sendMessage).toHaveBeenCalledTimes(1);
    expect(onAccepted).toHaveBeenCalledWith(SECOND_KEY);

    cleanup();
    state.sendMessage.mockClear();
    const plainView = render(
      <AgentRuntimeProvider
        agentName="main"
        sessionKey={SESSION_KEY}
        autoSendMessage="Hello, where do I begin?"
      >
        <div />
      </AgentRuntimeProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    plainView.rerender(
      <AgentRuntimeProvider
        agentName="main"
        sessionKey={SECOND_KEY}
        autoSendMessage="Hello, where do I begin?"
      >
        <div />
      </AgentRuntimeProvider>,
    );
    await runAutoSendWindow();
    expect(state.sendMessage).toHaveBeenCalledTimes(1);
    expect(state.sendMessage.mock.calls[0]?.[0]).toBe("Hello, where do I begin?");
  });
});
