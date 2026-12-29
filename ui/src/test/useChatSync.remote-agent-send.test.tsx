/** @vitest-environment jsdom */

// A chat with an agent on another installation, from the browser's send path.
//
// Until 2026-09-21 nobody could send one: every ordinary message went through
// the `agent` method, which refuses an imported agent outright
// (`direct_chat_only`), and the two `chat.send` callers in the hook both read
// an answer with no `runId` as "invalid response". Every two-instance journey
// drove `chat.send` over RPC, so nothing saw it.
//
// What is pinned here, through the real hook over a fake gateway:
//   - a remote chat sends through `chat.send`, never `agent`, and an accepted
//     answer with no `runId` is a success that starts no local run;
//   - the outbox row is retired by the durable row carrying its id and by
//     nothing else, so a reload mid-send cannot send to the peer twice;
//   - a second message typed while waiting simply sends;
//   - a typed stop goes to `chat.send` as typed, and the row behind it is
//     retired at once because the gateway writes nothing for it;
//   - a refusal puts the message back with the gateway's own sentence;
//   - the reply window is read back after a send and cleared by Stop;
//   - CONTROL: a local chat is untouched, including the no-`runId` error.

import "fake-indexeddb/auto";
import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { useChatSync } from "@/hooks/useChatSync";
import * as chatAttachmentStore from "@/lib/chat-attachment-store";
import { getVoiceMediaStore } from "@/lib/voice-media-store";

const { appendAttachmentManifest } = chatAttachmentStore;

const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));

type Row = Record<string, unknown>;
type RpcResponse = { ok: boolean; payload?: unknown; error?: unknown };

const STARTED: RpcResponse = { ok: true, payload: { status: "started", sessionKey: "k", contextKey: "ctx-1" } };

class RemoteChatGateway {
  status = "connected";
  error = null;
  httpBaseUrl = "mock://gateway";
  snapshot: { bootedAtMs?: number } | null = null;
  serverInfo = null;
  features: { methods: string[]; events: string[] } | null = { methods: ["chat.history.page"], events: [] };
  rows: Row[] = [];
  repliesAllowedUntil: number | null = null;
  chatSendResponse: RpcResponse = STARTED;
  agentResponse: RpcResponse = { ok: true, payload: { runId: "run-1" } };
  private subs = new Map<string, Set<(payload: unknown) => void>>();

  request = vi.fn(async (method: string, _params: Record<string, unknown>): Promise<RpcResponse> => {
    if (method === "chat.history.page") {
      return {
        ok: true,
        payload: {
          sessionId: "session-1",
          messages: this.rows,
          hasMore: false,
          oldestSeq: this.rows.length > 0 ? 1 : null,
          latestSeq: this.rows.length,
          totalCount: this.rows.length,
          lineage: "lineage-1",
          throughSeq: this.rows.length,
          rev: JSON.stringify(this.rows),
        },
      };
    }
    if (method === "chat.activity") {
      return {
        ok: true,
        payload: {
          status: null,
          activeRunId: null,
          sessionActivity: { state: "idle", active: false },
          a2aRepliesAllowedUntil: this.repliesAllowedUntil,
        },
      };
    }
    if (method === "chat.send") return this.chatSendResponse;
    if (method === "agent") return this.agentResponse;
    return { ok: true, payload: {} };
  });

  on(event: string, cb: (payload: unknown) => void) {
    let set = this.subs.get(event);
    if (!set) {
      set = new Set();
      this.subs.set(event, set);
    }
    set.add(cb);
    return () => set.delete(cb);
  }

  subscribe(event: string, cb: (payload: unknown) => void) {
    return this.on(event, cb);
  }

  onStatus() {
    return () => {};
  }

  emit(event: string, payload: unknown) {
    for (const cb of this.subs.get(event) ?? []) cb(payload);
  }

  calls(method: string) {
    return this.request.mock.calls.filter(([name]) => name === method).map(([, params]) => params);
  }

  /** The gateway's durable copy of a person's message, pushed after it is written. */
  pushPersonsRow(sessionKey: string, seq: number, text: string, clientMessageId: string) {
    const message = {
      role: "user",
      content: text,
      timestamp: Date.now(),
      __playerOne: { id: `row-${seq}`, seq, clientMessageId },
    };
    this.rows = [...this.rows, message];
    this.emit("session.message", { sessionKey, messageId: `row-${seq}`, messageSeq: seq, message });
  }
}

function createWrapper(gateway: RemoteChatGateway) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>;
  };
}

function mount(gateway: RemoteChatGateway, sessionKey: string, remoteAgent: boolean) {
  return renderHook(() => useChatSync(sessionKey, { agentId: "acme-researcher", remoteAgent }), {
    wrapper: createWrapper(gateway),
  });
}

beforeEach(() => {
  window.localStorage.clear();
  mocks.toastError.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("sending to an agent on another installation", () => {
  it("goes through chat.send, never agent, and an answer with no run id starts no run", async () => {
    const gateway = new RemoteChatGateway();
    const sessionKey = "agent:acme-researcher:aa:remote-send";
    const { result } = mount(gateway, sessionKey, true);
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("are the numbers ready?");
    });

    const sends = gateway.calls("chat.send");
    expect(sends).toHaveLength(1);
    expect(sends[0]).toEqual({
      sessionKey,
      message: "are the numbers ready?",
      idempotencyKey: expect.any(String),
    });
    expect(gateway.calls("agent")).toHaveLength(0);
    expect(result.current.isRunning).toBe(false);
    expect(mocks.toastError).not.toHaveBeenCalled();
    // Still the browser's own copy: accepted is not acknowledged.
    expect(JSON.stringify(result.current.messages).match(/are the numbers ready\?/g)).toHaveLength(1);
  });

  it("sends a message WITH AN ATTACHMENT through chat.send, manifest and all, and refuses nothing", async () => {
    // Files travel to an agent on another installation. The browser's part is the ordinary one: the file
    // is already uploaded as a workspace reference, the message text carries the `<chat-attachments>`
    // manifest exactly as in a local chat, and the GATEWAY lifts it out and offers the set.
    const gateway = new RemoteChatGateway();
    const sessionKey = "agent:acme-researcher:aa:remote-attachment";
    const { result } = mount(gateway, sessionKey, true);
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    const ref = {
      workspaceId: "ws-main",
      path: "attachments/2026/sep/21/q3.csv",
      fileName: "q3.csv",
      mimeType: "text/csv",
      size: 2048,
    };
    const text = appendAttachmentManifest("the numbers, attached", [ref]);
    await act(async () => {
      await result.current.sendMessage(text, undefined, [{ ...ref }]);
    });

    const sends = gateway.calls("chat.send");
    expect(sends).toHaveLength(1);
    // The manifest leaves in the message text, and NO attachment bytes or `attachments` field ride the RPC.
    expect(sends[0]).toEqual({ sessionKey, message: text, idempotencyKey: expect.any(String) });
    expect((sends[0] as { message: string }).message).toContain("<chat-attachments>");
    expect(gateway.calls("agent")).toHaveLength(0);
    expect(gateway.calls("chat.appendMessage")).toHaveLength(0);
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(result.current.isRunning).toBe(false);
  });

  it("uploads a recording to the workspace the provider names, since the agent has none here", async () => {
    const gateway = new RemoteChatGateway();
    const sessionKey = "agent:acme-researcher:aa:remote-voice";
    const store = getVoiceMediaStore();
    await store.open();
    const job = await store.createJob({
      ownerId: sessionKey,
      sessionKey,
      mimeType: "audio/webm",
      fileName: "recording.webm",
    });
    await store.finaliseJob(job.id, { sequence: 0, blob: new Blob(["voice"], { type: "audio/webm" }) });
    const ref = {
      workspaceId: "ws-main",
      path: "attachments/2026/dec/24/1a2b3c4d/recording.webm",
      fileName: "recording.webm",
      mimeType: "audio/webm",
      size: 5,
    };
    const upload = vi.spyOn(chatAttachmentStore, "uploadChatAttachment").mockResolvedValue(ref);
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "acme-researcher", uploadAgentId: "main", remoteAgent: true }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage(
        "",
        undefined,
        [{ mimeType: "audio/webm", fileName: "recording.webm", size: 5, localVoiceJobId: job.id, origin: "voice-recorder" }],
        "Voice note",
      );
    });

    expect(upload.mock.calls.map(([, agentId]) => agentId)).toEqual(["main"]);
    const sends = gateway.calls("chat.send");
    expect(sends).toHaveLength(1);
    expect((sends[0] as { message: string }).message).toContain(ref.path);
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("sends an attachment with no words at all", async () => {
    const gateway = new RemoteChatGateway();
    const sessionKey = "agent:acme-researcher:aa:remote-attachment-only";
    const { result } = mount(gateway, sessionKey, true);
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    const ref = { workspaceId: "ws-main", path: "attachments/2026/sep/21/a.png", fileName: "a.png", mimeType: "image/png", size: 10 };
    const text = appendAttachmentManifest("", [ref]);
    await act(async () => {
      await result.current.sendMessage(text, undefined, [{ ...ref }]);
    });
    expect(gateway.calls("chat.send")).toEqual([{ sessionKey, message: text, idempotencyKey: expect.any(String) }]);
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("sends a second message immediately and retires the first on its durable row", async () => {
    const gateway = new RemoteChatGateway();
    const sessionKey = "agent:acme-researcher:aa:remote-ack";
    const { result } = mount(gateway, sessionKey, true);
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("first");
    });
    const firstId = (gateway.calls("chat.send")[0] as { idempotencyKey: string }).idempotencyKey;

    await act(async () => {
      await result.current.sendMessage("second");
    });
    expect(gateway.calls("chat.send")).toHaveLength(2);
    expect((gateway.calls("chat.send")[1] as { message: string }).message).toBe("second");

    act(() => gateway.pushPersonsRow(sessionKey, 1, "first", firstId));

    expect(JSON.stringify(result.current.messages).match(/first/g)).toHaveLength(1);
    expect(gateway.calls("agent")).toHaveLength(0);
  });

  it("does not send again after a reload when the durable row is already there", async () => {
    const gateway = new RemoteChatGateway();
    const sessionKey = "agent:acme-researcher:aa:remote-reload";
    // The tab closed between the request and its answer: the outbox still holds
    // the row, and the gateway had already written the person's message.
    window.localStorage.setItem(
      `player-one:chat-queue:${sessionKey}`,
      JSON.stringify({
        version: 1,
        paused: false,
        pending: [{ kind: "message", id: "row-before-reload", createdAt: Date.now(), sessionKey, text: "sent once" }],
      }),
    );
    gateway.rows = [{
      role: "user",
      content: "sent once",
      timestamp: Date.now(),
      __playerOne: { id: "row-1", seq: 1, clientMessageId: "row-before-reload" },
    }];

    const { result } = mount(gateway, sessionKey, true);
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    await waitFor(() => expect(result.current.queuedCount).toBe(0));

    expect(gateway.calls("chat.send")).toHaveLength(0);
    expect(JSON.stringify(result.current.messages).match(/sent once/g)).toHaveLength(1);
  });

  it("sends a typed stop as typed, and retires the row the gateway writes nothing for", async () => {
    const gateway = new RemoteChatGateway();
    gateway.chatSendResponse = { ok: true, payload: { ok: true, aborted: false, runIds: [] } };
    const sessionKey = "agent:acme-researcher:aa:remote-stop-typed";
    const { result } = mount(gateway, sessionKey, true);
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("/stop");
    });

    expect(gateway.calls("chat.send")).toEqual([
      { sessionKey, message: "/stop", idempotencyKey: expect.any(String) },
    ]);
    await waitFor(() => expect(result.current.queuedCount).toBe(0));
    expect(JSON.stringify(result.current.messages)).not.toContain("/stop");
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("rejects a refused message with the gateway's own sentence so the composer restores it", async () => {
    const gateway = new RemoteChatGateway();
    const sentence = '"acme-researcher" runs on another instance and its access has been revoked.';
    gateway.chatSendResponse = {
      ok: false,
      error: { code: "INVALID_REQUEST", message: sentence, details: { reason: "grant_revoked" } },
    };
    const sessionKey = "agent:acme-researcher:aa:remote-refused";
    const { result } = mount(gateway, sessionKey, true);
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    let rejected = false;
    await act(async () => {
      try {
        await result.current.sendMessage("hello?");
      } catch {
        rejected = true;
      }
    });

    expect(rejected).toBe(true);
    expect(mocks.toastError).toHaveBeenCalledWith(sentence);
    expect(result.current.queuedMessages).toHaveLength(0);
    expect(result.current.isRunning).toBe(false);
  });

  it("reads the reply window back after a send, and Stop clears it through chat.abort", async () => {
    const gateway = new RemoteChatGateway();
    const sessionKey = "agent:acme-researcher:aa:remote-window";
    const { result } = mount(gateway, sessionKey, true);
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    expect(result.current.a2aRepliesAllowedUntil).toBeNull();

    // The send opens the window in the runtime; the hook reads it, never computes it.
    const until = Date.now() + 86_400_000;
    gateway.repliesAllowedUntil = until;
    await act(async () => {
      await result.current.sendMessage("take your time");
    });
    await waitFor(() => expect(result.current.a2aRepliesAllowedUntil).toBe(until));

    await act(async () => {
      await result.current.cancelRun();
    });
    expect(gateway.calls("chat.abort")).toEqual([{ sessionKey }]);
    expect(result.current.a2aRepliesAllowedUntil).toBeNull();
  });
});

describe("control: a local chat is untouched", () => {
  it("still sends an ordinary message through agent", async () => {
    const gateway = new RemoteChatGateway();
    const sessionKey = "agent:wanda:aa:local-send";
    const { result } = mount(gateway, sessionKey, false);
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("hello");
    });

    expect(gateway.calls("agent")).toHaveLength(1);
    expect(gateway.calls("chat.send")).toHaveLength(0);
    expect(result.current.isRunning).toBe(true);
  });

  it("still treats an agent answer with no run id as the error it is", async () => {
    const gateway = new RemoteChatGateway();
    gateway.agentResponse = { ok: true, payload: { status: "started" } };
    const sessionKey = "agent:wanda:aa:local-no-run-id";
    const { result } = mount(gateway, sessionKey, false);
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    let rejected = false;
    await act(async () => {
      try {
        await result.current.sendMessage("hello");
      } catch {
        rejected = true;
      }
    });

    expect(rejected).toBe(true);
    expect(mocks.toastError).toHaveBeenCalledWith(
      "Invalid response from the chat service. Your message was put back in the input.",
    );
    expect(result.current.isRunning).toBe(false);
  });

  it("still sends a slash command through the command path, which wants a run id", async () => {
    const gateway = new RemoteChatGateway();
    const sessionKey = "agent:wanda:aa:local-slash";
    const { result } = mount(gateway, sessionKey, false);
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    let rejected = false;
    await act(async () => {
      try {
        await result.current.sendMessage("/status");
      } catch {
        rejected = true;
      }
    });

    // `started` with no run id is a success ONLY for a remote chat.
    expect(rejected).toBe(true);
    expect(gateway.calls("chat.send")).toHaveLength(1);
    expect(mocks.toastError).toHaveBeenCalledWith(
      "Invalid response from the chat service. Your message was put back in the input.",
    );
  });
});
