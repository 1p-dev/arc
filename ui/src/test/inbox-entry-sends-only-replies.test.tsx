/** @vitest-environment jsdom */

/**
 * The Inbox entry's trust gate: every send from an entry answers that entry through `operator.replyToRequest`, and
 * nothing reaches a chat (D-1216-inbox-uses-the-real-chat-composer; the entry mode of AgentRuntimeProvider).
 *
 * The real AgentRuntimeProvider and the real assistant-ui runtime are mounted twice: a chat that is current behind
 * the panel (session mode), and the entry over it (entry mode). Sends are driven through the same calls the real
 * composer makes: `aui.composer().setText` (typing, and live dictation's `setTextAndSelection`), `addAttachment`,
 * `send()`, the recorder's `sendAudio`, and a card's `sendMessage`. The gateway records every method, so a send that
 * leaked anywhere else (chat.send, chat.appendMessage, agent, the composer queue) shows up by name.
 */

import { useEffect, type ReactNode } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAui } from "@assistant-ui/store";

const ENTRY_ID = "req-entry-1";
const OTHER_ENTRY_ID = "req-entry-2";
const CHAT_BEHIND = "agent:main:chat-behind";

const state = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; params: Record<string, unknown> }>,
  chatSend: vi.fn(),
  uploads: [] as string[],
}));

const gateway = vi.hoisted(() => ({
  request: vi.fn(async (method: string, params: Record<string, unknown>) => {
    state.calls.push({ method, params });
    if (method === "operator.replyToRequest") {
      return {
        ok: true,
        payload: {
          ok: true,
          requestId: params.requestId,
          runId: `run-${state.calls.length}`,
          userMessageId: `msg-${state.calls.length}`,
          sessionKey: "agent:planner:reply-target",
          replyTurnAt: new Date().toISOString(),
          request: { id: params.requestId },
        },
      };
    }
    return { ok: true, payload: {} };
  }),
  on: vi.fn(() => () => {}),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));
vi.mock("@/contexts/SessionContext", () => ({
  parseAgentIdFromKey: (key: string) => key.split(":")[1] ?? null,
  useSession: () => ({ setChatActive: vi.fn() }),
}));
vi.mock("@/hooks/useAgentUsage", () => ({ recordAgentUsage: vi.fn() }));
// The chat behind the panel: its session runtime, with its own send as a spy. A send from the entry must never reach it.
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
    sendMessage: state.chatSend,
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
  }),
}));
vi.mock("@/lib/chat-attachment-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-attachment-store")>()),
  buildSignedWorkspaceFileUrl: vi.fn(async () => "https://example.test/signed"),
  uploadChatAttachment: vi.fn(async (_gw: unknown, agentId: string, opts: { fileName: string; mimeType?: string; file: Blob }) => {
    state.uploads.push(`${agentId}/${opts.fileName}`);
    return { workspaceId: `ws-${agentId}`, path: `attachments/${opts.fileName}`, fileName: opts.fileName, mimeType: opts.mimeType ?? "application/octet-stream", size: opts.file.size };
  }),
}));
vi.mock("@/contexts/ChatModelContext", async () =>
  (await import("@/test/helpers/chat-model-context")).chatModelContextMock(),
);
vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/useSurfacePresence", () => ({ useSurfacePresence: () => undefined }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, allProjects: false, scopeProjectId: undefined }),
}));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));
vi.mock("@/monitors/projects", () => ({ DEFAULT_PROJECT_ID: "default", stampSessionProject: vi.fn() }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

import { AgentRuntimeProvider, useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { ENTRY_SEND_REFUSED, type InboxEntryRuntimeSource } from "@/components/assistant-ui/InboxEntryRuntime";
import { useAudioRecording } from "@/contexts/AudioRecordingContext";
import { toast } from "sonner";

type Handles = {
  aui: ReturnType<typeof useAui>;
  composer: ReturnType<typeof useChatComposer>;
  audio: ReturnType<typeof useAudioRecording>;
};

function Probe({ into }: { into: { current: Handles | null } }) {
  const aui = useAui();
  const composer = useChatComposer();
  const audio = useAudioRecording();
  useEffect(() => {
    into.current = { aui, composer, audio };
  });
  return null;
}

/** Every gateway method a send could leave by, other than the entry's reply. */
const CHAT_SEND_METHODS = /^(chat\.send|chat\.appendMessage|agent|chat\.queue\.|sessions\.send)/;

function replies() {
  return state.calls.filter((c) => c.method === "operator.replyToRequest");
}
function leaks() {
  return state.calls.filter((c) => CHAT_SEND_METHODS.test(c.method));
}

function mountEntryOverChat(entry: InboxEntryRuntimeSource | null) {
  const behind = { current: null as Handles | null };
  const front = { current: null as Handles | null };
  const wrap = (children: ReactNode) => <>{children}</>;
  render(
    wrap(
      <>
        <AgentRuntimeProvider agentName="main" sessionKey={CHAT_BEHIND}>
          <Probe into={behind} />
        </AgentRuntimeProvider>
        <AgentRuntimeProvider agentName="planner" inboxEntry={entry}>
          <Probe into={front} />
        </AgentRuntimeProvider>
      </>,
    ),
  );
  return { behind, front };
}

async function typeAndSend(handles: Handles, text: string, file?: File) {
  await act(async () => {
    handles.aui.composer().setText(text);
    if (file) await handles.aui.composer().addAttachment(file);
  });
  await act(async () => {
    await handles.aui.composer().send();
  });
}

const entry = (overrides: Partial<InboxEntryRuntimeSource> = {}): InboxEntryRuntimeSource => ({
  requestId: ENTRY_ID,
  messages: [],
  loading: false,
  ...overrides,
});

beforeEach(() => {
  state.calls = [];
  state.uploads = [];
  state.chatSend.mockReset();
  gateway.request.mockClear();
  vi.mocked(toast.error).mockClear();
});

afterEach(() => {
  cleanup();
});

describe("an Inbox entry sends only replies to itself", () => {
  it("typed, attached and voice-note sends go to replyToRequest for this entry, with another chat current", async () => {
    const { front } = mountEntryOverChat(entry());
    await waitFor(() => expect(front.current).not.toBeNull());
    const handles = front.current as Handles;

    await typeAndSend(handles, "Does it change anything I would see while typing?");
    await waitFor(() => expect(replies()).toHaveLength(1));
    await typeAndSend(handles, "Here is the screenshot.", new File(["png"], "shot.png", { type: "image/png" }));
    await waitFor(() => expect(replies()).toHaveLength(2));
    await act(async () => {
      await handles.audio.sendAudio({ blob: new Blob(["voice"], { type: "audio/webm" }), durationMs: 1200 });
    });

    await waitFor(() => expect(replies()).toHaveLength(3));
    expect(replies().map((c) => c.params.requestId)).toEqual([ENTRY_ID, ENTRY_ID, ENTRY_ID]);
    expect(replies()[0].params.message).toBe("Does it change anything I would see while typing?");
    expect(replies()[1].params.attachments).toEqual([
      expect.objectContaining({ workspaceId: "ws-planner", path: "attachments/shot.png", fileName: "shot.png" }),
    ]);
    expect(replies()[2].params.attachments).toEqual([
      expect.objectContaining({ origin: "voice-recorder", mimeType: "audio/webm" }),
    ]);
    // Each reply carries its own idempotency key.
    expect(new Set(replies().map((c) => c.params.idempotencyKey)).size).toBe(3);
    expect(leaks()).toEqual([]);
    expect(state.calls.filter((c) => c.method === "chat.send")).toHaveLength(0);
    // Nothing reached the chat behind the panel.
    expect(state.chatSend).not.toHaveBeenCalled();
  });

  it("a dictated sentence sent from the composer is a reply to this entry", async () => {
    const { front } = mountEntryOverChat(entry());
    await waitFor(() => expect(front.current).not.toBeNull());
    const handles = front.current as Handles;

    // Live dictation writes into the composer through setTextAndSelection -> aui.composer().setText, interim text
    // first, then the final words, and the operator presses send.
    await act(async () => {
      handles.aui.composer().setText("Hold it until");
    });
    await act(async () => {
      handles.aui.composer().setText("Hold it until the review lands, then merge.");
    });
    await act(async () => {
      await handles.aui.composer().send();
    });

    await waitFor(() => expect(replies()).toHaveLength(1));
    expect(replies()[0].params).toMatchObject({ requestId: ENTRY_ID, message: "Hold it until the review lands, then merge." });
    expect(leaks()).toEqual([]);
    expect(state.chatSend).not.toHaveBeenCalled();
  });

  it("a card press inside the entry answers the entry, not a chat", async () => {
    const { front } = mountEntryOverChat(entry());
    await waitFor(() => expect(front.current).not.toBeNull());
    await act(async () => {
      await (front.current as Handles).composer.sendMessage("Merge", undefined, undefined, "Merge");
    });
    expect(replies()).toHaveLength(1);
    expect(replies()[0].params).toMatchObject({ requestId: ENTRY_ID, message: "Merge" });
    expect(leaks()).toEqual([]);
    expect(state.chatSend).not.toHaveBeenCalled();
  });

  it("two entries open at once each answer only themselves", async () => {
    const first = { current: null as Handles | null };
    const second = { current: null as Handles | null };
    render(
      <>
        <AgentRuntimeProvider agentName="planner" inboxEntry={entry()}>
          <Probe into={first} />
        </AgentRuntimeProvider>
        <AgentRuntimeProvider agentName="planner" inboxEntry={entry({ requestId: OTHER_ENTRY_ID })}>
          <Probe into={second} />
        </AgentRuntimeProvider>
      </>,
    );
    await waitFor(() => expect(first.current && second.current).toBeTruthy());
    await typeAndSend(second.current as Handles, "Only for the second one.");
    await waitFor(() => expect(replies()).toHaveLength(1));
    await typeAndSend(first.current as Handles, "Only for the first one.");
    await waitFor(() => expect(replies()).toHaveLength(2));
    expect(replies().map((c) => [c.params.requestId, c.params.message])).toEqual([
      [OTHER_ENTRY_ID, "Only for the second one."],
      [ENTRY_ID, "Only for the first one."],
    ]);
  });

  it("fails closed: an entry with no sender sends nothing on any path", async () => {
    for (const source of [null, entry({ requestId: "" }), entry({ requestId: "   " })]) {
      state.calls = [];
      const { front } = mountEntryOverChat(source);
      await waitFor(() => expect(front.current).not.toBeNull());
      const handles = front.current as Handles;

      await act(async () => {
        handles.aui.composer().setText("This must not go anywhere.");
      });
      await act(async () => {
        await handles.aui.composer().send();
      });
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(ENTRY_SEND_REFUSED));
      await expect(handles.audio.sendAudio({ blob: new Blob(["v"], { type: "audio/webm" }), durationMs: 10 })).rejects.toThrow(ENTRY_SEND_REFUSED);
      await expect(handles.audio.sendAudioChunk(new Blob(["v"]), { seq: 0, isFinal: true })).rejects.toThrow(ENTRY_SEND_REFUSED);
      await expect(handles.composer.sendMessage("card press")).rejects.toThrow(ENTRY_SEND_REFUSED);

      expect(replies()).toEqual([]);
      expect(leaks()).toEqual([]);
      expect(state.uploads).toEqual([]);
      expect(state.chatSend).not.toHaveBeenCalled();
      // The words go back in the draft: nothing was sent.
      await waitFor(() => expect(handles.aui.composer().getState().text).toBe("This must not go anywhere."));
      cleanup();
    }
  });

  it("refuses streaming voice even with a sender: an entry has no transcript to append to", async () => {
    const { front } = mountEntryOverChat(entry());
    await waitFor(() => expect(front.current).not.toBeNull());
    await expect((front.current as Handles).audio.sendAudioChunk(new Blob(["v"]), { seq: 0, isFinal: true })).rejects.toThrow(ENTRY_SEND_REFUSED);
    expect(state.calls).toEqual([]);
  });

  it("a refused reply keeps the draft and sends nowhere else", async () => {
    gateway.request.mockImplementationOnce(async (method: string, params: Record<string, unknown>) => {
      state.calls.push({ method, params });
      return { ok: false, error: { code: "not_pending", message: "This entry is no longer waiting." } };
    });
    const { front } = mountEntryOverChat(entry());
    await waitFor(() => expect(front.current).not.toBeNull());
    const handles = front.current as Handles;
    await act(async () => {
      handles.aui.composer().setText("Too late?");
    });
    await act(async () => {
      await handles.aui.composer().send();
    });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("This entry is no longer waiting."));
    expect(replies()).toHaveLength(1);
    expect(leaks()).toEqual([]);
    expect(state.chatSend).not.toHaveBeenCalled();
    await waitFor(() => expect(handles.aui.composer().getState().text).toBe("Too late?"));
  });
});
