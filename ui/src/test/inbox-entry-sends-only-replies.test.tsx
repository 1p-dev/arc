/** @vitest-environment jsdom */

/**
 * The Inbox entry's trust gate: every send from an entry answers that entry through `operator.replyToRequest`, and
 * nothing reaches a chat (the entry mode of AgentRuntimeProvider).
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
  deletedVoiceJobs: [] as string[],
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

vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway, useFeatures: () => null }));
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
vi.mock("@/monitors/projects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/projects")>()),
  DEFAULT_PROJECT_ID: "default",
  stampSessionProject: vi.fn(),
}));
vi.mock("@/lib/voice-media-store", () => ({
  getVoiceMediaStore: () => ({ deleteJob: async (id: string) => void state.deletedVoiceJobs.push(id) }),
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

import { AgentRuntimeProvider, useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { ENTRY_SEND_REFUSED, type InboxEntryRuntimeSource } from "@/components/assistant-ui/InboxEntryRuntime";
import { useAudioRecording } from "@/contexts/AudioRecordingContext";
import type { RawChatMessage } from "@/lib/message-converter";
import { toast } from "sonner";
import { SendOrCancel } from "@/components/assistant-ui/thread/composer";
import { TooltipProvider } from "@/components/ui/tooltip";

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
  state.deletedVoiceJobs = [];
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
      await handles.audio.sendAudio({
        blob: new Blob(["voice"], { type: "audio/webm" }),
        durationMs: 1200,
        jobId: "voice-job-1",
        ownerId: `inbox-entry:${ENTRY_ID}`,
        sessionKey: `inbox-entry:${ENTRY_ID}`,
      });
    });

    await waitFor(() => expect(replies()).toHaveLength(3));
    // The sent note's saved copy is cleared, so reopening the entry does not offer it again.
    expect(state.deletedVoiceJobs).toEqual(["voice-job-1"]);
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

  // Real cards in an entry are read-only today (their owner check never matches the entry's scope), so nothing calls
  // this path from a card yet; it is driven directly to pin where it goes if one ever does.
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
        await handles.aui.composer().addAttachment(new File(["png"], "private.png", { type: "image/png" }));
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

  it("refuses a saved voice note recorded for another chat, and sends nothing", async () => {
    const { front } = mountEntryOverChat(entry());
    await waitFor(() => expect(front.current).not.toBeNull());
    await expect(
      (front.current as Handles).audio.sendAudio({
        blob: new Blob(["v"], { type: "audio/webm" }),
        durationMs: 10,
        jobId: "voice-job-other",
        sessionKey: CHAT_BEHIND,
        ownerId: CHAT_BEHIND,
      }),
    ).rejects.toThrow(/belongs to another chat/);
    expect(replies()).toEqual([]);
    expect(state.uploads).toEqual([]);
    expect(state.deletedVoiceJobs).toEqual([]);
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
      return { ok: false, error: { code: "not_pending", message: "This entry is no longer waiting." } } as never;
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

/** One view whose entry changes under it, as the Inbox's entry area does when a link opens another entry. */
function mountSwitchable(first: InboxEntryRuntimeSource) {
  const front = { current: null as Handles | null };
  const view = (source: InboxEntryRuntimeSource) => (
    <AgentRuntimeProvider agentName="planner" inboxEntry={source}>
      <Probe into={front} />
    </AgentRuntimeProvider>
  );
  const r = render(view(first));
  return { front, switchTo: (source: InboxEntryRuntimeSource) => r.rerender(view(source)) };
}

function threadTexts(handles: Handles): string[] {
  return handles.aui
    .thread()
    .getState()
    .messages.map((m: { content: ReadonlyArray<{ type: string; text?: string }> }) =>
      m.content.filter((p) => p.type === "text").map((p) => p.text).join(""),
    );
}

function holdNextReply(answer: (params: Record<string, unknown>) => unknown) {
  let release: () => void = () => {};
  gateway.request.mockImplementationOnce(async (method: string, params: Record<string, unknown>) => {
    state.calls.push({ method, params });
    await new Promise<void>((r) => (release = r));
    return answer(params) as never;
  });
  return () => release();
}

describe("an Inbox entry's composer after a send", () => {
  it("offers no Stop: a reply is an answer, not a run, and the entry has nothing to stop", async () => {
    const front = { current: null as Handles | null };
    const view = render(
      <TooltipProvider>
        <AgentRuntimeProvider agentName="planner" inboxEntry={entry()}>
          <Probe into={front} />
          <SendOrCancel onSend={() => {}} />
        </AgentRuntimeProvider>
      </TooltipProvider>,
    );
    await waitFor(() => expect(front.current).not.toBeNull());
    await typeAndSend(front.current as Handles, "What comes first?");
    await waitFor(() => expect(replies()).toHaveLength(1));
    // The sent reply is the thread's last row, inside the window where a chat shows Stop before its run is adopted.
    const rows = (front.current as Handles).aui.thread().getState().messages;
    expect(rows.at(-1)?.role).toBe("user");
    expect(view.queryByRole("button", { name: /stop reply/i })).toBeNull();
    expect(view.container.querySelector("button[data-stop-disabled]")).toBeNull();
  });
});

describe("the entry hears its draft", () => {
  it("is told the composer's words as they change, and the clear after a send", async () => {
    const onDraft = vi.fn();
    const { front } = mountEntryOverChat(entry({ onDraft }));
    await waitFor(() => expect(front.current).not.toBeNull());
    await act(async () => {
      (front.current as Handles).aui.composer().setText("Hold on, one more thing");
    });
    await waitFor(() => expect(onDraft).toHaveBeenLastCalledWith("Hold on, one more thing"));
    await act(async () => {
      await (front.current as Handles).aui.composer().send();
    });
    await waitFor(() => expect(onDraft).toHaveBeenLastCalledWith(""));
  });
});

describe("an Inbox entry while the agent works on a reply", () => {
  function mountWorking(working: InboxEntryRuntimeSource["working"], messages: RawChatMessage[] = []) {
    const front = { current: null as Handles | null };
    const tree = (source: InboxEntryRuntimeSource) => (
      <TooltipProvider>
        <AgentRuntimeProvider agentName="planner" inboxEntry={source}>
          <Probe into={front} />
          <SendOrCancel onSend={() => {}} />
        </AgentRuntimeProvider>
      </TooltipProvider>
    );
    const view = render(tree(entry({ working, messages })));
    return { front, view, rerender: (next: InboxEntryRuntimeSource) => view.rerender(tree(next)) };
  }
  const sent: RawChatMessage = { role: "user", content: "we dont support gemini anymore!", createdAt: new Date(), messageId: "inbox-thread:inbox-reply:req-entry-1:a" };

  it("runs as a chat does, with the reply to come as a running row for the progress line, and still no Stop", async () => {
    const { front, view } = mountWorking("waiting", [sent]);
    await waitFor(() => expect(front.current).not.toBeNull());
    const thread = (front.current as Handles).aui.thread().getState();
    expect(thread.isRunning).toBe(true);
    // The row the chat's progress line draws on: the reply to come, after the operator's own.
    expect(thread.messages.at(-2)?.role).toBe("user");
    expect(thread.messages.at(-1)).toMatchObject({ role: "assistant", status: { type: "running" } });
    expect(view.queryByRole("button", { name: /stop reply/i })).toBeNull();
  });

  it("sends a second reply meanwhile to this entry only, as the chat's queue send", async () => {
    const { front, view } = mountWorking("running", [sent]);
    await waitFor(() => expect(front.current).not.toBeNull());
    await act(async () => {
      (front.current as Handles).aui.composer().setText("also check the side-by-side one");
    });
    expect(view.getByRole("button", { name: "Add to queue" })).toBeTruthy();
    await act(async () => {
      await (front.current as Handles).aui.composer().send();
    });
    await waitFor(() => expect(replies()).toHaveLength(1));
    expect(replies()[0].params).toMatchObject({ requestId: ENTRY_ID, message: "also check the side-by-side one" });
    expect(leaks()).toEqual([]);
    expect(state.chatSend).not.toHaveBeenCalled();
  });

  it("stops running the moment the reply's work is over", async () => {
    const { front, rerender } = mountWorking("running", [sent]);
    await waitFor(() => expect(front.current).not.toBeNull());
    expect((front.current as Handles).aui.thread().getState().isRunning).toBe(true);
    rerender(entry({ working: null, messages: [sent] }));
    await waitFor(() => expect((front.current as Handles).aui.thread().getState().isRunning).toBe(false));
    expect((front.current as Handles).aui.thread().getState().messages.map((m) => m.role)).toEqual(["user"]);
  });
});

describe("moving from one entry to another never carries a send across", () => {
  it("a draft typed for A is gone after moving to B", async () => {
    const { front, switchTo } = mountSwitchable(entry());
    await waitFor(() => expect(front.current).not.toBeNull());
    await act(async () => {
      (front.current as Handles).aui.composer().setText("Yes, ship A.");
    });
    await act(async () => switchTo(entry({ requestId: OTHER_ENTRY_ID })));
    expect((front.current as Handles).aui.composer().getState().text).toBe("");
  });

  it("a reply to A that lands after moving to B stays A's: not in B's thread, B's handler not told", async () => {
    const release = holdNextReply((params) => ({
      ok: true,
      payload: { ok: true, requestId: params.requestId, runId: "run-A", userMessageId: "m-A", sessionKey: "s", replyTurnAt: "t", request: { id: params.requestId } },
    }));
    const onRepliedA = vi.fn();
    const onRepliedB = vi.fn();
    const { front, switchTo } = mountSwitchable(entry({ onReplied: onRepliedA }));
    await waitFor(() => expect(front.current).not.toBeNull());
    await act(async () => {
      (front.current as Handles).aui.composer().setText("Only for A.");
      void (front.current as Handles).aui.composer().send();
    });
    await act(async () => switchTo(entry({ requestId: OTHER_ENTRY_ID, onReplied: onRepliedB })));
    await act(async () => {
      release();
    });
    await waitFor(() => expect(onRepliedA).toHaveBeenCalledTimes(1));
    expect(replies().map((c) => c.params.requestId)).toEqual([ENTRY_ID]);
    expect(threadTexts(front.current as Handles)).not.toContain("Only for A.");
    expect(onRepliedB).not.toHaveBeenCalled();
  });

  it("a refused reply to A that comes back after moving to B does not put A's words in B's composer", async () => {
    const release = holdNextReply(() => ({ ok: false, error: { code: "not_pending", message: "gone" } }));
    const { front, switchTo } = mountSwitchable(entry());
    await waitFor(() => expect(front.current).not.toBeNull());
    await act(async () => {
      (front.current as Handles).aui.composer().setText("A's words.");
      void (front.current as Handles).aui.composer().send();
    });
    await act(async () => switchTo(entry({ requestId: OTHER_ENTRY_ID })));
    await act(async () => {
      release();
    });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("gone"));
    expect((front.current as Handles).aui.composer().getState().text).toBe("");
  });

  it("an upload in flight when the entry changes still answers the entry it was sent from", async () => {
    const store = await import("@/lib/chat-attachment-store");
    let releaseUpload: () => void = () => {};
    vi.mocked(store.uploadChatAttachment).mockImplementationOnce(async (_gw, agentId, opts) => {
      await new Promise<void>((r) => (releaseUpload = r));
      state.uploads.push(`${agentId}/${opts.fileName}`);
      return { workspaceId: "ws-planner", path: `attachments/${opts.fileName}`, fileName: opts.fileName, mimeType: "image/png", size: 3 };
    });
    const { front, switchTo } = mountSwitchable(entry());
    await waitFor(() => expect(front.current).not.toBeNull());
    await act(async () => {
      (front.current as Handles).aui.composer().setText("With the screenshot.");
      await (front.current as Handles).aui.composer().addAttachment(new File(["png"], "shot.png", { type: "image/png" }));
    });
    await act(async () => {
      void (front.current as Handles).aui.composer().send();
    });
    await act(async () => switchTo(entry({ requestId: OTHER_ENTRY_ID })));
    await act(async () => {
      releaseUpload();
    });
    await waitFor(() => expect(replies()).toHaveLength(1));
    expect(replies()[0].params.requestId).toBe(ENTRY_ID);
  });
});

/**
 * A sent reply stays on screen until the entry's own thread carries it (17 Dec): the thread holds a reply only once its
 * queued turn is written, so a re-read before then must not take the row away, and the row the thread then brings
 * replaces it with no gap and no second copy.
 */
describe("a sent reply stays until the entry's thread carries it", () => {
  /** One view whose entry source (its thread's rows) the test re-reads, as a live arc.changed re-read does. */
  function mountReadable(rows: RawChatMessage[] = []) {
    const front = { current: null as Handles | null };
    let current = entry({ messages: rows });
    const view = () => (
      <AgentRuntimeProvider agentName="planner" inboxEntry={current}>
        <Probe into={front} />
      </AgentRuntimeProvider>
    );
    const r = render(view());
    // Every read hands a new array, as useInboxEntry does, whether or not anything changed.
    const reread = (next: RawChatMessage[], answeredRuns: string[] = []) => {
      current = { ...current, messages: [...next], answeredRuns };
      r.rerender(view());
    };
    return { front, reread };
  }
  const agentRow = (id: string, text: string): RawChatMessage => ({ role: "assistant", content: text, messageId: `inbox-thread:${id}` });
  const operatorRow = (id: string, text: string): RawChatMessage => ({ role: "user", content: text, messageId: `inbox-thread:${id}` });
  const count = (handles: Handles, text: string) => threadTexts(handles).filter((t) => t === text).length;

  it("keeps a sent reply through re-reads that do not carry it yet, then swaps in the thread's row with no second copy", async () => {
    const base = [agentRow("a1", "Merge or hold?")];
    const { front, reread } = mountReadable(base);
    await waitFor(() => expect(front.current).not.toBeNull());
    await typeAndSend(front.current as Handles, "Hold it for now.");
    await waitFor(() => expect(replies()).toHaveLength(1));
    const sentId = String((await gateway.request.mock.results.at(-1)?.value)?.payload?.userMessageId);
    expect(count(front.current as Handles, "Hold it for now.")).toBe(1);

    // The agent is busy: three reads come back without the reply's turn, one with a new agent row.
    await act(async () => reread(base));
    await act(async () => reread(base));
    await act(async () => reread([...base, agentRow("a2", "Still checking.")]));
    expect(count(front.current as Handles, "Hold it for now.")).toBe(1);

    // The turn is written: the thread's own row replaces the shown one.
    await act(async () => reread([...base, agentRow("a2", "Still checking."), operatorRow(sentId, "Hold it for now.")]));
    expect(count(front.current as Handles, "Hold it for now.")).toBe(1);
    await act(async () => reread([...base, agentRow("a2", "Still checking."), operatorRow(sentId, "Hold it for now.")]));
    expect(count(front.current as Handles, "Hold it for now.")).toBe(1);
  });

  it("shows a reply from the moment it is sent, before the server answers", async () => {
    const release = holdNextReply((params) => ({
      ok: true,
      payload: { ok: true, requestId: params.requestId, runId: "run-1", userMessageId: "m-1", sessionKey: "s", replyTurnAt: "t", request: { id: params.requestId } },
    }));
    const { front } = mountReadable();
    await waitFor(() => expect(front.current).not.toBeNull());
    await act(async () => {
      (front.current as Handles).aui.composer().setText("Where is it?");
      void (front.current as Handles).aui.composer().send();
    });
    await waitFor(() => expect(count(front.current as Handles, "Where is it?")).toBe(1));
    await act(async () => release());
    expect(count(front.current as Handles, "Where is it?")).toBe(1);
  });

  it("takes a refused reply's row back and puts the words back in the box", async () => {
    gateway.request.mockImplementationOnce(async (method: string, params: Record<string, unknown>) => {
      state.calls.push({ method, params });
      return { ok: false, error: { code: "not_pending", message: "This entry is no longer waiting." } } as never;
    });
    const { front } = mountReadable();
    await waitFor(() => expect(front.current).not.toBeNull());
    await typeAndSend(front.current as Handles, "Too late?");
    await waitFor(() => expect((front.current as Handles).aui.composer().getState().text).toBe("Too late?"));
    expect(count(front.current as Handles, "Too late?")).toBe(0);
  });

  /** The files the thread's rows draw, in order: what each is drawn as, its name, its address and its place. */
  const drawnFiles = (handles: Handles) =>
    handles.aui
      .thread()
      .getState()
      .messages.flatMap((m: { content: ReadonlyArray<Record<string, unknown>> }) =>
        m.content
          .filter((p) => p.type !== "text")
          .map((p) => [p.type, p.filename, p.type === "image" ? p.image : p.data, p.path]),
      );
  const PDF = () => new File(["pdf bytes"], "brief.pdf", { type: "application/pdf" });
  const DRAWN_PDF = ["file", "brief.pdf", "https://example.test/signed", "attachments/brief.pdf"];
  async function attach(handles: Handles, ...files: File[]) {
    await act(async () => {
      for (const file of files) await handles.aui.composer().addAttachment(file);
    });
  }

  it("shows a reply of files alone as its files, until the answer to it is in the thread", async () => {
    const { front, reread } = mountReadable();
    await waitFor(() => expect(front.current).not.toBeNull());
    const handles = front.current as Handles;
    await attach(handles, PDF(), new File(["png"], "shot.png", { type: "image/png" }));
    await act(async () => {
      await handles.aui.composer().send();
    });
    await waitFor(() => expect(replies()).toHaveLength(1));
    const both = [DRAWN_PDF, ["image", "shot.png", "https://example.test/signed", "attachments/shot.png"]];
    expect(drawnFiles(front.current as Handles)).toEqual(both);
    const runId = String((await gateway.request.mock.results.at(-1)?.value)?.payload?.runId);
    await act(async () => reread([agentRow("a1", "Still checking.")], ["run-of-another-reply"]));
    expect(drawnFiles(front.current as Handles)).toEqual(both);
    await act(async () => reread([agentRow("a2", "Got them.")], ["run-of-another-reply", runId]));
    expect(drawnFiles(front.current as Handles)).toEqual([]);
  });

  it("draws the files a read names by their place alone, signed by this browser", async () => {
    const part = (type: string, fileName: string, mimeType: string) =>
      ({ type, fileName, mimeType, workspaceId: "ws-planner", path: `attachments/${fileName}` });
    const row: RawChatMessage = {
      role: "user",
      content: [{ ...part("file", "brief.pdf", "application/pdf"), url: "" }, part("image", "shot.png", "image/png")],
      messageId: "inbox-thread:m1",
    };
    const { front } = mountReadable([row]);
    await waitFor(() =>
      expect(drawnFiles(front.current as Handles)).toEqual([
        DRAWN_PDF,
        ["image", "shot.png", "https://example.test/signed", "attachments/shot.png"],
      ]),
    );
  });

  it("shows a reply's files under its words", async () => {
    const { front } = mountReadable();
    await waitFor(() => expect(front.current).not.toBeNull());
    await typeAndSend(front.current as Handles, "Here is the brief.", PDF());
    await waitFor(() => expect(replies()).toHaveLength(1));
    expect(threadTexts(front.current as Handles)).toEqual(["Here is the brief."]);
    expect(drawnFiles(front.current as Handles)).toEqual([DRAWN_PDF]);
  });

  it("shows the files sent with a voice note", async () => {
    const { front } = mountReadable();
    await waitFor(() => expect(front.current).not.toBeNull());
    await act(async () => {
      await (front.current as Handles).audio.sendAudio({ blob: new Blob(["v"], { type: "audio/webm" }), durationMs: 900 }, [
        { file: PDF(), name: "brief.pdf", contentType: "application/pdf" },
      ]);
    });
    await waitFor(() => expect(count(front.current as Handles, "Voice note")).toBe(1));
    expect(drawnFiles(front.current as Handles)).toEqual([DRAWN_PDF]);
  });

  it("takes a refused reply's files off the thread and puts them back in the box", async () => {
    const release = holdNextReply(() => ({ ok: false, error: { code: "not_pending", message: "This entry is no longer waiting." } }));
    const { front } = mountReadable();
    await waitFor(() => expect(front.current).not.toBeNull());
    await attach(front.current as Handles, PDF());
    await act(async () => {
      void (front.current as Handles).aui.composer().send();
    });
    await waitFor(() => expect(drawnFiles(front.current as Handles)).toEqual([DRAWN_PDF]));
    await act(async () => release());
    await waitFor(() =>
      expect((front.current as Handles).aui.composer().getState().attachments.map((a) => a.name)).toEqual(["brief.pdf"]),
    );
    expect(drawnFiles(front.current as Handles)).toEqual([]);
  });

  it("keeps two quick replies, in order, until each is carried", async () => {
    const { front, reread } = mountReadable();
    await waitFor(() => expect(front.current).not.toBeNull());
    await typeAndSend(front.current as Handles, "First.");
    await waitFor(() => expect(replies()).toHaveLength(1));
    await typeAndSend(front.current as Handles, "Second.");
    await waitFor(() => expect(replies()).toHaveLength(2));
    await act(async () => reread([]));
    expect(threadTexts(front.current as Handles)).toEqual(["First.", "Second."]);
    const firstId = String(replies()[0] && (await gateway.request.mock.results[0]?.value)?.payload?.userMessageId);
    await act(async () => reread([operatorRow(firstId, "First.")]));
    expect(threadTexts(front.current as Handles)).toEqual(["First.", "Second."]);
  });

  it("keeps a voice note while the agent posts other things, until the answer to that note is in the thread", async () => {
    const { front, reread } = mountReadable();
    await waitFor(() => expect(front.current).not.toBeNull());
    await act(async () => {
      await (front.current as Handles).audio.sendAudio({ blob: new Blob(["v"], { type: "audio/webm" }), durationMs: 900 });
    });
    await waitFor(() => expect(count(front.current as Handles, "Voice note")).toBe(1));
    const runId = String((await gateway.request.mock.results.at(-1)?.value)?.payload?.runId);
    // Another turn of the agent's lands first: the note is still waiting for its own.
    const other = { ...agentRow("a1", "Still checking."), createdAt: new Date(Date.now() + 1000) };
    await act(async () => reread([other], ["run-of-another-reply"]));
    expect(count(front.current as Handles, "Voice note")).toBe(1);
    await act(async () => reread([other, agentRow("a2", "Got it.")], ["run-of-another-reply", runId]));
    expect(count(front.current as Handles, "Voice note")).toBe(0);
  });

  it("lets a voice note the server named no run for go once the thread has the answer under the note's own id", async () => {
    gateway.request.mockImplementationOnce(async (method: string, params: Record<string, unknown>) => {
      state.calls.push({ method, params });
      return { ok: true, payload: { ok: true, requestId: params.requestId, userMessageId: "m-note", sessionKey: "s", replyTurnAt: "t", request: { id: params.requestId } } } as never;
    });
    const { front, reread } = mountReadable();
    await waitFor(() => expect(front.current).not.toBeNull());
    await act(async () => {
      await (front.current as Handles).audio.sendAudio({ blob: new Blob(["v"], { type: "audio/webm" }), durationMs: 900 });
    });
    await act(async () => reread([agentRow("a1", "Still checking.")], ["run-of-another-reply"]));
    expect(count(front.current as Handles, "Voice note")).toBe(1);
    await act(async () => reread([agentRow("a2", "Got it.")], ["m-note"]));
    expect(count(front.current as Handles, "Voice note")).toBe(0);
  });

  it("drops a reply the server gave no id for at the next read, since only a read can show it", async () => {
    gateway.request.mockImplementationOnce(async (method: string, params: Record<string, unknown>) => {
      state.calls.push({ method, params });
      return { ok: true, payload: { ok: true, requestId: params.requestId, runId: "r", sessionKey: "s", replyTurnAt: "t", request: { id: params.requestId } } } as never;
    });
    const { front, reread } = mountReadable();
    await waitFor(() => expect(front.current).not.toBeNull());
    await typeAndSend(front.current as Handles, "No id.");
    await waitFor(() => expect(count(front.current as Handles, "No id.")).toBe(1));
    await act(async () => reread([]));
    expect(count(front.current as Handles, "No id.")).toBe(0);
  });
});
