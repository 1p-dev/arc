/** @vitest-environment jsdom */

import { useEffect, type ReactNode } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  cancelRun: vi.fn(),
  enqueueSessionSettingsChange: vi.fn(),
  gateway: { request: vi.fn() },
  runtimeOptions: null as null | { onNew?: (message: unknown) => Promise<void> },
  sendMessage: vi.fn(),
  sendNowFromQueue: vi.fn(),
  setChatActive: vi.fn(),
}));

vi.mock("@assistant-ui/react", () => ({
  AssistantRuntimeProvider: ({ children }: { children: ReactNode }) => children,
  useExternalStoreRuntime: (options: { onNew?: (message: unknown) => Promise<void> }) => {
    state.runtimeOptions = options;
    return { thread: { composer: { addAttachment: vi.fn(), setText: vi.fn() } } };
  },
}));

vi.mock("@/contexts/SessionContext", () => ({
  parseAgentIdFromKey: () => "engram",
  useSession: () => ({ setChatActive: state.setChatActive }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
}));

vi.mock("@/hooks/useAgentUsage", () => ({
  recordAgentUsage: vi.fn(),
}));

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
    enqueueSessionSettingsChange: state.enqueueSessionSettingsChange,
    removeQueuedMessage: vi.fn(),
    updateQueuedMessage: vi.fn(),
    moveQueuedMessage: vi.fn(),
    clearQueuedMessages: vi.fn(),
    editingQueuedId: null,
    startEditingQueued: vi.fn(),
    stopEditingQueued: vi.fn(),
    sendNowFromQueue: state.sendNowFromQueue,
    pauseQueue: vi.fn(),
    resumeQueue: vi.fn(),
    cancelRun: state.cancelRun,
  }),
}));

vi.mock("@/lib/message-converter", () => ({
  convertToThreadMessages: () => [],
}));

vi.mock("@/lib/chat-attachment-adapter", () => ({
  ChatAttachmentAdapter: class {},
}));

vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModelSendRef: () => ({ current: null }),
  useChatModelChatStartedRef: () => ({ current: false }),
  useChatModelSessionSettingsQueueRef: () => ({ current: null }),
  useChatModelSessionKeyRef: () => ({ current: null }),
  useChatModel: () => ({
    restoreModel: vi.fn(),
    restoreSettings: vi.fn(),
    restoreFallback: vi.fn(),
    notifyRunState: vi.fn(),
    activeModel: null,
    consumePendingSessionSettings: () => ({}),
    awaitPendingSessionSettings: async () => true,
    applyQueuedSessionSettings: vi.fn(),
  }),
}));

vi.mock("@/contexts/AudioRecordingContext", () => ({
  AudioRecordingProvider: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/useSurfacePresence", () => ({ useSurfacePresence: () => undefined }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, selectedProjectId: "default" }),
}));
vi.mock("@/monitors/projects", () => ({
  DEFAULT_PROJECT_ID: "default",
  stampSessionProject: vi.fn(),
}));

import {
  AgentRuntimeProvider,
  useChatComposer,
} from "@/components/assistant-ui/AgentRuntimeProvider";

function ProgrammaticSubmitProbe() {
  const composer = useChatComposer();

  useEffect(() => {
    void composer.sendMessage("blocked direct submit");
    void composer.sendNowFromQueue("queued-message");
  }, [composer]);

  return null;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.runtimeOptions = null;
  state.sendMessage.mockResolvedValue(undefined);
  state.sendNowFromQueue.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe("AgentRuntimeProvider read-only policy", () => {
  it("blocks direct, queued and runtime submissions", async () => {
    render(
      <AgentRuntimeProvider
        agentName="engram"
        sessionKey="agent:engram:sleep:run-1"
        readOnly
      >
        <ProgrammaticSubmitProbe />
      </AgentRuntimeProvider>,
    );

    await waitFor(() => expect(state.runtimeOptions?.onNew).toBeTypeOf("function"));
    await act(async () => {
      await state.runtimeOptions?.onNew?.({ content: [], attachments: [] });
    });

    expect(state.sendMessage).not.toHaveBeenCalled();
    expect(state.sendNowFromQueue).not.toHaveBeenCalled();
    expect(state.cancelRun).not.toHaveBeenCalled();
  });
});
