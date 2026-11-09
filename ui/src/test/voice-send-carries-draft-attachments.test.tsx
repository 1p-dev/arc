/** @vitest-environment jsdom */

// #536: a voice note must carry the composer's draft attachments in the SAME
// turn, not leave them behind for a later one.
//
// This exists because the field report and the code disagreed. On mai the turn
// went with the recording alone (`.prompt-capture.json`: one attachments block,
// the `.webm` only, zero `.pdf`), while the tree's `handleSendAudio` plainly
// builds `[...draftUploads.attachments, attachment]`. Reading the code cannot
// settle that -- a Vite tab open since before the fix runs the old module
// indefinitely and nothing in the page says so. Only an observation of the
// current code separates "our code is broken" from "our code never ran".
//
// So the first case is the decisive one: drive the real provider's send path
// and assert the submitted payload carries BOTH. If it fails, the defect is in
// the tree. If it passes, the field failure was environmental and the remedy is
// a hard reload, not a code change.
//
// The remaining cases pin the attachment contract that fix depends on, in
// particular the library's two-branch `addAttachment`: a `File` keeps its
// `file`, a `CreateAttachment` is rebuilt from a whitelist and loses it. Our
// upload step filters on `att.file`, so an attachment that lost it is dropped
// silently -- no error, no upload, the turn simply goes without it.

import { type ReactNode } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type SendAudioFn = (
  recording: { blob: Blob; durationMs: number },
  draftAttachments?: ReadonlyArray<{ file?: File; name?: string; contentType?: string }>,
) => Promise<void>;

const state = vi.hoisted(() => ({
  gateway: { request: vi.fn() },
  sendMessage: vi.fn(),
  setChatActive: vi.fn(),
  stampSessionProject: vi.fn(),
  onSendAudio: null as null | SendAudioFn,
  runtimeOptions: null as null | { onNew?: (m: unknown) => Promise<void> },
  uploadedFiles: [] as Array<{ name: string }>,
  progressUpdates: [] as Array<{ active: boolean }>,
  addedToComposer: [] as unknown[],
  chatStartedRef: { current: false } as { current: boolean },
  settingsReady: true,
}));

vi.mock("@assistant-ui/react", () => ({
  AssistantRuntimeProvider: ({ children }: { children: ReactNode }) => children,
  useExternalStoreRuntime: (options: { onNew?: (m: unknown) => Promise<void> }) => {
    state.runtimeOptions = options;
    return {
      thread: {
        composer: {
          addAttachment: vi.fn(async (a: unknown) => {
            state.addedToComposer.push(a);
          }),
          setText: vi.fn(),
          getState: () => ({ text: "" }),
        },
      },
    };
  },
}));

vi.mock("@/contexts/SessionContext", () => ({
  parseAgentIdFromKey: () => "main",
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
    sendNowFromQueue: vi.fn(),
    pauseQueue: vi.fn(),
    resumeQueue: vi.fn(),
    cancelRun: vi.fn(),
  }),
}));

vi.mock("@/lib/message-converter", () => ({ convertToThreadMessages: () => [] }));
vi.mock("@/lib/chat-attachment-adapter", () => ({ ChatAttachmentAdapter: class {} }));

// The upload step is stubbed, but it keeps the `att.file` filter that the real
// one applies -- that filter is exactly what drops an attachment which lost its
// file, so a stub without it would hide the failure this test exists to catch.
vi.mock("@/lib/chat-attachment-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-attachment-store")>()),
  buildSignedWorkspaceFileUrl: vi.fn(),
  uploadChatAttachment: vi.fn(async (_gw: unknown, _agent: unknown, opts: { file: File }) => {
    state.uploadedFiles.push({ name: opts.file.name });
    return { path: `attachments/${opts.file.name}`, name: opts.file.name };
  }),
}));

vi.mock("@/lib/voice-media-store", () => ({
  getVoiceMediaStore: () => ({
    open: vi.fn().mockResolvedValue(undefined),
    getJob: vi.fn().mockResolvedValue(undefined),
    createJob: vi.fn().mockResolvedValue({ id: "job-1" }),
    finaliseJob: vi.fn().mockResolvedValue(undefined),
    checkpointJob: vi.fn().mockResolvedValue(undefined),
    reconstructBlob: vi.fn(),
    deleteJob: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModelSendRef: () => ({ current: null }),
  useChatModelChatStartedRef: () => state.chatStartedRef,
  useChatModelSessionSettingsQueueRef: () => ({ current: null }),
  useChatModelSessionKeyRef: () => ({ current: null }),
  useChatModelSessionSettingsCancelRef: () => ({ current: null }),
  useChatModel: () => ({
    restoreModel: vi.fn(),
    restorePinActor: vi.fn(),
    restoreSettings: vi.fn(),
    restoreFallback: vi.fn(),
    notifyRunState: vi.fn(),
    activeModel: null,
    consumePendingSessionSettings: () => ({}),
    awaitPendingSessionSettings: async () => state.settingsReady,
    applyQueuedSessionSettings: vi.fn(),
  }),
}));

// Capture the provider's real onSendAudio rather than rendering a recorder.
vi.mock("@/contexts/AudioRecordingContext", () => ({
  AudioRecordingProvider: ({
    children,
    onSendAudio,
  }: {
    children: ReactNode;
    onSendAudio: SendAudioFn;
  }) => {
    state.onSendAudio = onSendAudio;
    return children;
  },
}));

vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/useSurfacePresence", () => ({ useSurfacePresence: () => undefined }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, allProjects: false, scopeProjectId: undefined }),
}));
// The provider asks the roster whether the chat's agent runs elsewhere.
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));
vi.mock("@/monitors/projects", () => ({
  DEFAULT_PROJECT_ID: "default",
  stampSessionProject: state.stampSessionProject,
}));

import {
  AgentRuntimeProvider,
  useChatUploadProgress,
} from "@/components/assistant-ui/AgentRuntimeProvider";

/** Records every upload-progress value the provider publishes. */
function UploadProgressProbe() {
  const progress = useChatUploadProgress();
  state.progressUpdates.push({ active: progress.active });
  return null;
}

const SESSION_KEY = "agent:main:aa:08bac898-14b6-4b2c-be43-6eb52cad3d9a";

beforeEach(() => {
  vi.clearAllMocks();
  state.onSendAudio = null;
  state.runtimeOptions = null;
  state.uploadedFiles = [];
  state.progressUpdates = [];
  state.addedToComposer = [];
  state.chatStartedRef = { current: false };
  state.settingsReady = true;
  state.sendMessage.mockResolvedValue(undefined);
  state.stampSessionProject.mockResolvedValue(undefined);
});

afterEach(cleanup);

async function mountAndGetSendAudio(): Promise<SendAudioFn> {
  render(
    <AgentRuntimeProvider agentName="main" sessionKey={SESSION_KEY}>
      <UploadProgressProbe />
    </AgentRuntimeProvider>,
  );
  await waitFor(() => expect(state.onSendAudio).not.toBeNull());
  return state.onSendAudio as SendAudioFn;
}

/**
 * What the payload actually carried, in order.
 *
 * An uploaded RpcAttachment identifies itself by `path`, not `name` -- the
 * upload step rebuilds the entry from its ref rather than passing the composer
 * attachment through, so matching on `name` alone silently misses a present
 * attachment. Fall back through both and match on substring at the call sites.
 */
function submittedAttachmentIds(): string[] {
  const call = state.sendMessage.mock.calls.at(-1);
  const attachments = (call?.[2] ?? []) as Array<{ name?: string; path?: string }>;
  return attachments.map((a) => a.path ?? a.name ?? "(unidentified)");
}

describe("voice send carries the composer's draft attachments", () => {
  it("submits the draft attachment AND the recording in one turn", async () => {
    const sendAudio = await mountAndGetSendAudio();
    const pdf = new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" });

    await act(async () => {
      await sendAudio(
        { blob: new Blob(["audio"], { type: "audio/webm" }), durationMs: 1200 },
        [{ file: pdf, name: "report.pdf", contentType: "application/pdf" }],
      );
    });

    expect(state.sendMessage).toHaveBeenCalledTimes(1);
    const ids = submittedAttachmentIds();
    // Both, in one payload. On mai the turn carried the recording alone.
    expect(ids.length).toBe(2);
    expect(ids.some((id) => id.includes("report.pdf"))).toBe(true);
    // The draft goes first, so the recording stays the last part of the turn.
    expect(ids[0]).toContain("report.pdf");
  });

  it("sends the recording alone when there is no draft attachment", async () => {
    const sendAudio = await mountAndGetSendAudio();

    await act(async () => {
      await sendAudio({ blob: new Blob(["audio"], { type: "audio/webm" }), durationMs: 900 });
    });

    expect(state.sendMessage).toHaveBeenCalledTimes(1);
    expect(submittedAttachmentIds().length).toBe(1);
    // No upload should have been attempted for a turn with no draft.
    expect(state.uploadedFiles).toEqual([]);
  });

  it("clears the upload progress even when the voice upload throws", async () => {
    // setUploadProgress(idleUploadProgress) is the ONLY clear. Without a
    // finally around the voice upload, a failure leaves the progress row on
    // screen for good -- a stuck bar the operator cannot dismiss.
    const { uploadChatAttachment } = await import("@/lib/chat-attachment-store");
    vi.mocked(uploadChatAttachment).mockRejectedValueOnce(new Error("upload exploded"));

    const sendAudio = await mountAndGetSendAudio();
    const pdf = new File(["%PDF-1.4"], "boom.pdf", { type: "application/pdf" });

    await act(async () => {
      await sendAudio(
        { blob: new Blob(["audio"], { type: "audio/webm" }), durationMs: 500 },
        [{ file: pdf, name: "boom.pdf", contentType: "application/pdf" }],
      ).catch(() => {});
    });

    // Whatever else happened, the last published progress must be idle.
    expect(state.progressUpdates.at(-1)?.active).toBe(false);
  });

  it("restores a rejected draft's attachment as a real File, not a stripped copy", async () => {
    // AgentRuntimeProvider's onNew bounces the message back into the composer
    // when session settings are not ready. Handing the composer the attachment
    // OBJECT takes the library's whitelist branch, which drops `file`; the
    // upload step then filters it out and the retry sends without it, silently.
    state.chatStartedRef = { current: true };
    state.settingsReady = false;

    render(
      <AgentRuntimeProvider agentName="main" sessionKey={SESSION_KEY}>
        <UploadProgressProbe />
      </AgentRuntimeProvider>,
    );
    await waitFor(() => expect(state.runtimeOptions?.onNew).toBeTypeOf("function"));

    const pdf = new File(["%PDF-1.4"], "restored.pdf", { type: "application/pdf" });
    await act(async () => {
      await state.runtimeOptions?.onNew?.({
        content: [{ type: "text", text: "with a file" }],
        attachments: [{ file: pdf, name: "restored.pdf", contentType: "application/pdf" }],
      });
    });

    expect(state.addedToComposer).toHaveLength(1);
    // A File, so the adapter branch runs and `file` survives the round trip.
    expect(state.addedToComposer[0]).toBeInstanceOf(File);
    expect((state.addedToComposer[0] as File).name).toBe("restored.pdf");
  });

  it("drops an attachment that lost its file, silently, which is the trap", async () => {
    // The shape a library `CreateAttachment` produces: rebuilt from a
    // whitelist of {id, type, name, contentType, content}, with `file` absent.
    // Our upload filters on `att.file`, so this is dropped with no error and
    // the turn goes without it -- the exact silent failure #536 is about.
    const sendAudio = await mountAndGetSendAudio();

    await act(async () => {
      await sendAudio(
        { blob: new Blob(["audio"], { type: "audio/webm" }), durationMs: 800 },
        [{ name: "stripped.pdf", contentType: "application/pdf" }],
      );
    });

    expect(state.sendMessage).toHaveBeenCalledTimes(1);
    // Only the recording survives; nothing was uploaded for the fileless entry.
    expect(submittedAttachmentIds().length).toBe(1);
    expect(submittedAttachmentIds().some((id) => id.includes("stripped.pdf"))).toBe(false);
    expect(state.uploadedFiles).toEqual([]);
  });
});
