/** @vitest-environment jsdom */

import { useContext, useEffect, type ReactNode } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReplyWaitingLabelContext } from "@/components/assistant-ui/thread/reply-waiting-label";
import type { ComposerQueueWaitReason } from "@/lib/server-composer-queue";

const state = vi.hoisted(() => ({
  cancelRun: vi.fn(),
  buildSignedWorkspaceFileUrl: vi.fn(),
  enqueueSessionSettingsChange: vi.fn(),
  gateway: { request: vi.fn() },
  runtimeOptions: null as null | { onNew?: (message: unknown) => Promise<void> },
  sendAudio: null as null | ((recording: unknown, draft?: unknown) => Promise<void>),
  sendMessage: vi.fn(),
  setChatActive: vi.fn(),
  uploadChatAttachment: vi.fn(),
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
    pauseQueue: vi.fn(),
    resumeQueue: vi.fn(),
    cancelRun: state.cancelRun,
    // Per-test field overrides (e.g. seededFromRevisitCache) -- spread last.
    ...state.chatSyncOverrides,
  }),
}));

vi.mock("@/lib/message-converter", () => ({
  convertToThreadMessages: () => [],
}));

// The voice path opens an IndexedDB job store before submitting. jsdom has no
// IndexedDB, and the store is not what these assertions are about -- the turn's
// SHAPE is. Stubbed to the minimum handleSendAudio calls.
vi.mock("@/lib/voice-media-store", () => ({
  getVoiceMediaStore: () => ({
    open: async () => undefined,
    getJob: async () => undefined,
    createJob: async () => ({ id: "voice-job-1" }),
    finaliseJob: async () => undefined,
    checkpointJob: async () => undefined,
    deleteJob: async () => undefined,
    reconstructBlob: async () => new Blob(),
  }),
}));

vi.mock("@/lib/chat-attachment-adapter", () => ({
  ChatAttachmentAdapter: class {},
}));

vi.mock("@/lib/chat-attachment-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-attachment-store")>()),
  buildSignedWorkspaceFileUrl: state.buildSignedWorkspaceFileUrl,
  uploadChatAttachment: state.uploadChatAttachment,
}));

vi.mock("@/contexts/ChatModelContext", async () =>
  (await import("@/test/helpers/chat-model-context")).chatModelContextMock(),
);

// Capture the sender the runtime hands the provider, so a test can drive the
// voice path directly -- the same trick the harness uses for `onNew`. Going
// through the real context would test the context, not the turn's shape.
vi.mock("@/contexts/AudioRecordingContext", () => ({
  AudioRecordingProvider: ({
    children,
    onSendAudio,
  }: {
    children: ReactNode;
    onSendAudio: (recording: unknown, draft?: unknown) => Promise<void>;
  }) => {
    state.sendAudio = onSendAudio;
    return children;
  },
}));

vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/useSurfacePresence", () => ({ useSurfacePresence: () => undefined }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => state.project,
}));
// The provider asks the roster whether the chat's agent runs elsewhere.
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));
vi.mock("@/monitors/projects", () => ({
  DEFAULT_PROJECT_ID: "default",
  stampSessionProject: state.stampSessionProject,
}));

import {
  AgentRuntimeProvider,
  useChatComposer,
  useChatHistoryState,
} from "@/components/assistant-ui/AgentRuntimeProvider";

function ProgrammaticSubmitProbe() {
  const composer = useChatComposer();

  useEffect(() => {
    void composer.sendMessage("blocked direct submit");
  }, [composer]);

  return null;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.runtimeOptions = null;
  state.sendAudio = null;
  state.chatSyncOverrides = {};
  state.project.enabled = false;
  state.project.allProjects = false;
  state.project.scopeProjectId = undefined;
  state.buildSignedWorkspaceFileUrl.mockResolvedValue("https://example.test/signed/interview.m4a");
  state.sendMessage.mockResolvedValue(undefined);
  state.uploadChatAttachment.mockResolvedValue({
    workspaceId: "workspace-test",
    path: "attachments/interview.m4a",
    fileName: "interview.m4a",
    mimeType: "audio/mp4",
    size: 12,
  });
  state.stampSessionProject.mockResolvedValue(undefined);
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
    expect(state.cancelRun).not.toHaveBeenCalled();
  });

  it.each([true, false])("tells a card whether the chat is only read: %s", async (readOnly) => {
    let composer: ReturnType<typeof useChatComposer> | undefined;
    function Probe() {
      composer = useChatComposer();
      return null;
    }
    render(
      <AgentRuntimeProvider agentName="main" sessionKey="agent:main:aa:market" readOnly={readOnly}>
        <Probe />
      </AgentRuntimeProvider>,
    );
    expect(composer!.readOnly).toBe(readOnly);
  });
});

describe("AgentRuntimeProvider project stamping", () => {
  it("stamps a new concrete-project chat but never stamps while All projects is active", async () => {
    state.project.enabled = true;
    state.project.scopeProjectId = "project-a";
    const concrete = render(
      <AgentRuntimeProvider agentName="engram">
        <div />
      </AgentRuntimeProvider>,
    );
    await waitFor(() => expect(state.runtimeOptions?.onNew).toBeTypeOf("function"));
    await act(async () => {
      await state.runtimeOptions?.onNew?.({
        content: [{ type: "text", text: "hello" }],
        attachments: [],
      });
    });
    expect(state.stampSessionProject).toHaveBeenCalledWith(
      state.gateway,
      expect.any(String),
      "project-a",
    );
    concrete.unmount();

    vi.clearAllMocks();
    state.project.allProjects = true;
    state.project.scopeProjectId = undefined;
    render(
      <AgentRuntimeProvider agentName="engram">
        <div />
      </AgentRuntimeProvider>,
    );
    await waitFor(() => expect(state.runtimeOptions?.onNew).toBeTypeOf("function"));
    await act(async () => {
      await state.runtimeOptions?.onNew?.({
        content: [{ type: "text", text: "hello" }],
        attachments: [],
      });
    });
    expect(state.stampSessionProject).not.toHaveBeenCalled();
  });
});

describe("AgentRuntimeProvider audio attachment transport", () => {
  it("uploads generic audio once and submits only its workspace reference", async () => {
    render(
      <AgentRuntimeProvider
        agentName="engram"
        sessionKey="agent:engram:aa:audio-reference"
      >
        <div />
      </AgentRuntimeProvider>,
    );

    await waitFor(() => expect(state.runtimeOptions?.onNew).toBeTypeOf("function"));
    const file = new File(["audio bytes"], "interview.m4a", { type: "audio/mp4" });
    await act(async () => {
      await state.runtimeOptions?.onNew?.({
        content: [{ type: "text", text: "Transcribe this" }],
        attachments: [{
          file,
          name: "interview.m4a",
          contentType: "audio/mp4",
          content: [],
        }],
      });
    });

    expect(state.uploadChatAttachment).toHaveBeenCalledWith(
      state.gateway,
      "engram",
      expect.objectContaining({ file, fileName: "interview.m4a", mimeType: "audio/mp4" }),
    );
    expect(state.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining("<chat-attachments>"),
      undefined,
      [expect.objectContaining({
        mimeType: "audio/mp4",
        fileName: "interview.m4a",
        workspaceId: "workspace-test",
        path: "attachments/interview.m4a",
      })],
      "Transcribe this",
      // No durable outbox: audio attached with the paperclip is an ordinary
      // file the operator may want converted, analysed or merely stored, so it
      // takes the fast inline route and is transcribed only on request. Only a
      // microphone recording, whose transcript IS the message, needs the
      // runtime to open it before the turn starts.
      { typedInComposer: true },
    );
    const submittedAttachment = state.sendMessage.mock.calls[0]?.[2]?.[0];
    expect(submittedAttachment).not.toHaveProperty("content");
  });
});

/**
 * #536: a voice note sent with files already attached must carry them.
 *
 * The voice path built its own payload -- `[recording]` and nothing else -- and
 * never read the composer draft, so attachments stayed behind and went out on
 * the next ordinary submit. The model answered the speech without the files and
 * received them, out of context, a turn later: deferred rather than dropped,
 * which reads worse because the reply looks like they were ignored.
 */
describe("a voice note carries what was attached before it", () => {
  async function sendVoiceWith(draft: Array<{ file: File; name: string; contentType: string }>) {
    render(
      <AgentRuntimeProvider agentName="engram" sessionKey="agent:engram:aa:voice-with-files">
        <div />
      </AgentRuntimeProvider>,
    );
    await waitFor(() => expect(state.sendAudio).toBeTypeOf("function"));
    await act(async () => {
      await state.sendAudio?.(
        { blob: new Blob(["voice"], { type: "audio/webm" }), durationMs: 1200 },
        draft,
      );
    });
  }

  const PDF = () => new File(["pdf bytes"], "brief.pdf", { type: "application/pdf" });

  it("sends the attachment and the recording in ONE turn", async () => {
    state.uploadChatAttachment.mockResolvedValue({
      workspaceId: "workspace-test",
      path: "attachments/brief.pdf",
      fileName: "brief.pdf",
      mimeType: "application/pdf",
      size: 9,
    });

    await sendVoiceWith([{ file: PDF(), name: "brief.pdf", contentType: "application/pdf" }]);

    // One turn, not two. Two calls would be the old behaviour wearing a
    // different shape: the files arriving as their own turn.
    expect(state.sendMessage).toHaveBeenCalledTimes(1);

    const attachments = state.sendMessage.mock.calls[0]?.[2] ?? [];
    expect(attachments).toHaveLength(2);
    // Attachment first, voice last -- the operator's ordering: the files are
    // already there when the voice goes.
    expect(attachments[0]).toMatchObject({ fileName: "brief.pdf", path: "attachments/brief.pdf" });
    expect(attachments[1]).toMatchObject({ origin: "voice-recorder" });
  });

  // The first-turn contract this path carries is what 9b501c272 depends on.
  // Widening the payload must not have altered it.
  it("keeps the durable-outbox option the voice turn depends on", async () => {
    state.uploadChatAttachment.mockResolvedValue({
      workspaceId: "workspace-test",
      path: "attachments/brief.pdf",
      fileName: "brief.pdf",
      mimeType: "application/pdf",
      size: 9,
    });

    await sendVoiceWith([{ file: PDF(), name: "brief.pdf", contentType: "application/pdf" }]);

    expect(state.sendMessage.mock.calls[0]?.[4]).toMatchObject({ requireDurableOutbox: true });
    expect(state.sendMessage.mock.calls[0]?.[3]).toBe("Voice note");
  });

  // A voice note with nothing attached must be exactly what it was before.
  it("still sends a bare recording alone", async () => {
    await sendVoiceWith([]);

    expect(state.sendMessage).toHaveBeenCalledTimes(1);
    expect(state.sendMessage.mock.calls[0]?.[2]).toHaveLength(1);
    expect(state.uploadChatAttachment).not.toHaveBeenCalled();
  });
});

// The revisit-cache provenance flag must survive the hook -> ChatHistoryState
// context hop, or Thread silently loses its instant reveal (a soft regression
// no other test would catch).
describe("ChatHistoryState plumbing", () => {
  function SeededProbe({ onValue }: { onValue: (seeded: boolean) => void }) {
    const { seededFromRevisitCache } = useChatHistoryState();
    useEffect(() => {
      onValue(seededFromRevisitCache);
    }, [onValue, seededFromRevisitCache]);
    return null;
  }

  it("carries seededFromRevisitCache from useChatSync into the context", async () => {
    state.chatSyncOverrides = { seededFromRevisitCache: true };
    const seen: boolean[] = [];
    render(
      <AgentRuntimeProvider agentName="engram" sessionKey="agent:engram:aa:seeded-1" readOnly>
        <SeededProbe onValue={(value) => seen.push(value)} />
      </AgentRuntimeProvider>,
    );
    await waitFor(() => expect(seen.length).toBeGreaterThan(0));
    expect(seen.at(-1)).toBe(true);
  });

  function SessionNotFoundProbe({ onValue }: { onValue: (missing: boolean) => void }) {
    const { sessionNotFound } = useChatHistoryState();
    useEffect(() => {
      onValue(Boolean(sessionNotFound));
    }, [onValue, sessionNotFound]);
    return null;
  }

  it("carries sessionNotFound into ChatHistoryState for an explicitly opened session", async () => {
    state.chatSyncOverrides = { sessionNotFound: true };
    const seen: boolean[] = [];
    render(
      <AgentRuntimeProvider agentName="main" sessionKey="agent:main:aa:trashed-chat">
        <SessionNotFoundProbe onValue={(value) => seen.push(value)} />
      </AgentRuntimeProvider>,
    );
    await waitFor(() => expect(seen.length).toBeGreaterThan(0));
    expect(seen.at(-1)).toBe(true);
  });

  it("keeps sessionNotFound false on a blank new chat without an explicit sessionKey", async () => {
    state.chatSyncOverrides = { sessionNotFound: true };
    const seen: boolean[] = [];
    render(
      <AgentRuntimeProvider agentName="main">
        <SessionNotFoundProbe onValue={(value) => seen.push(value)} />
      </AgentRuntimeProvider>,
    );
    await waitFor(() => expect(seen.length).toBeGreaterThan(0));
    expect(seen.at(-1)).toBe(false);
  });

  it("says whether the chat a send began in is still the one open, once it was left or another was opened", () => {
    let chatIsOpen: (() => boolean) | undefined;
    function Probe() {
      chatIsOpen = useChatComposer().chatIsOpen;
      return null;
    }
    const chat = (sessionKey: string) => (
      <AgentRuntimeProvider agentName="main" sessionKey={sessionKey}>
        <Probe />
      </AgentRuntimeProvider>
    );
    const view = render(chat("agent:main:aa:first"));
    const inFirst = chatIsOpen!;
    expect(inFirst()).toBe(true);
    view.rerender(chat("agent:main:aa:second"));
    expect(inFirst()).toBe(false);
    const inSecond = chatIsOpen!;
    expect(inSecond()).toBe(true);
    view.unmount();
    expect(inSecond()).toBe(false);
  });
});

describe("command-line backend wait reason plumbing", () => {
  function WaitReasonProbe({
    onValue,
  }: {
    onValue: (value: { cliWaitReason: ComposerQueueWaitReason | null; waitingLabel: string | null }) => void;
  }) {
    const { cliWaitReason = null } = useChatComposer();
    const waitingLabel = useContext(ReplyWaitingLabelContext);
    useEffect(() => {
      onValue({ cliWaitReason, waitingLabel });
    }, [cliWaitReason, onValue, waitingLabel]);
    return null;
  }

  it("carries cliWaitReason into ChatComposerCtx and sets ReplyWaitingLabelContext only for other_chat", async () => {
    const seen: Array<{ cliWaitReason: ComposerQueueWaitReason | null; waitingLabel: string | null }> = [];
    state.chatSyncOverrides = { cliWaitReason: "other_chat", isRunning: true, queuedMessages: [] };
    const { rerender } = render(
      <AgentRuntimeProvider agentName="main" sessionKey="agent:main:aa:cli-wait">
        <WaitReasonProbe onValue={(value) => seen.push(value)} />
      </AgentRuntimeProvider>,
    );
    await waitFor(() => expect(seen.length).toBeGreaterThan(0));
    expect(seen.at(-1)).toEqual({
      cliWaitReason: "other_chat",
      waitingLabel: "Waiting for another chat",
    });

    state.chatSyncOverrides = { cliWaitReason: "after_reply", isRunning: true, queuedMessages: [] };
    rerender(
      <AgentRuntimeProvider agentName="main" sessionKey="agent:main:aa:cli-wait">
        <WaitReasonProbe onValue={(value) => seen.push(value)} />
      </AgentRuntimeProvider>,
    );
    await waitFor(() => expect(seen.at(-1)?.cliWaitReason).toBe("after_reply"));
    expect(seen.at(-1)).toEqual({
      cliWaitReason: "after_reply",
      waitingLabel: null,
    });

    state.chatSyncOverrides = { cliWaitReason: null, isRunning: false, queuedMessages: [] };
    rerender(
      <AgentRuntimeProvider agentName="main" sessionKey="agent:main:aa:cli-wait">
        <WaitReasonProbe onValue={(value) => seen.push(value)} />
      </AgentRuntimeProvider>,
    );
    await waitFor(() => expect(seen.at(-1)?.cliWaitReason).toBeNull());
    expect(seen.at(-1)).toEqual({
      cliWaitReason: null,
      waitingLabel: null,
    });
  });
});
