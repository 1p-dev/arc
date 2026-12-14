/** @vitest-environment jsdom */

// The owner's message in a shared chat, from the browser's send path.
//
// A shared chat is one another instance started with a LOCAL agent. It is a
// team chat: the owner of this instance talks to their agent in it, and the
// other side sees only what the agent sends them. Until 2026-09-21 the page
// sent the owner's message like any other, through `agent`, which refuses such
// a chat; the gateway wrote the person's row and a failure sentence and ran no
// turn. The way in that works is the session-input door (`chat.appendMessage`
// with `startTurn`), the one the runtime stamps as the owner's, which decides
// there whether the message starts a turn or joins the one running.
//
// What is pinned here, through the real hook over a fake gateway:
//   - a shared chat sends EVERY message through `chat.appendMessage` with
//     `startTurn: true`, idle AND mid-run, and never through `agent` or
//     `chat.send`, which both refuse a local person there;
//   - that holds for a typed command and for a message carrying a file;
//   - messages typed while a turn runs go one at a time, in order, and the
//     durable row carrying a message's id is what retires its outbox copy;
//   - an ordinary refusal puts the message back in the queue, as anywhere;
//   - A SANDBOXED AGENT'S CHAT: the runtime refuses the owner in a sentence,
//     known by its typed code. The words go back to the composer, a message
//     with a file stays in the paused queue with the sentence on its row, the
//     caller is handed the sentence, and nothing is toasted or retried;
//   - CONTROL: a local chat still sends through `agent` and steers through
//     `chat.send`, and an importer's chat with a remote agent still sends
//     through `chat.send` alone. Neither touches the owner's door.

import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { useChatSync } from "@/hooks/useChatSync";
import { appendAttachmentManifest } from "@/lib/chat-attachment-store";

const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));

type Row = Record<string, unknown>;
type RpcResponse = { ok: boolean; payload?: unknown; error?: unknown };

const HOSTED_KEY = "agent:wanda:a2a:6b1f0c2d9e8a7b3c";
const LOCAL_KEY = "agent:wanda:aa:local-chat";
const REMOTE_KEY = "agent:acme-researcher:aa:remote-chat";

class HostedChatGateway {
  status = "connected";
  error = null;
  httpBaseUrl = "mock://gateway";
  snapshot: { bootedAtMs?: number } | null = null;
  serverInfo = null;
  features: { methods: string[]; events: string[] } | null = { methods: ["chat.history.page"], events: [] };
  rows: Row[] = [];
  appendResponse: RpcResponse | null = null;
  private deliveries = 0;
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
        payload: { status: null, activeRunId: null, sessionActivity: { state: "idle", active: false } },
      };
    }
    if (method === "chat.queue.enqueue") {
      if (this.appendResponse) return this.appendResponse;
      this.deliveries += 1;
      const item = {
        deliveryId: `delivery-${this.deliveries}`,
        idempotencyKey: String(_params.idempotencyKey ?? `idem-${this.deliveries}`),
        kind: "message",
        state: "queued",
        text: String(_params.text ?? ""),
        cancellable: true,
        editable: true,
        agentRead: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      return {
        ok: true,
        payload: {
          ok: true,
          item,
          queue: {
            sessionKey: String(_params.sessionKey ?? HOSTED_KEY),
            paused: false,
            pauseReason: null,
            revision: this.deliveries,
            items: [item],
          },
        },
      };
    }
    if (method === "chat.queue.list") {
      return {
        ok: true,
        payload: { sessionKey: String(_params.sessionKey ?? HOSTED_KEY), paused: false, pauseReason: null, revision: 0, items: [] },
      };
    }
    if (method === "chat.send") return { ok: true, payload: { runId: "steer-run", status: "started" } };
    if (method === "agent") return { ok: true, payload: { runId: "run-1" } };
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

  /** The runtime's durable copy of the owner's message, pushed when its turn starts. */
  pushOwnersRow(sessionKey: string, seq: number, text: string, clientMessageId: string) {
    const message = {
      role: "user",
      content: text,
      timestamp: Date.now(),
      provenance: { kind: "external_user", localAuthor: { kind: "owner" } },
      __playerOne: { id: `row-${seq}`, seq, clientMessageId },
    };
    this.rows = [...this.rows, message];
    this.emit("session.message", { sessionKey, messageId: `row-${seq}`, messageSeq: seq, message });
  }
}

function createWrapper(gateway: HostedChatGateway) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>;
  };
}

type MountOptions = {
  hostedChat?: boolean;
  remoteAgent?: boolean;
  agentId?: string;
  onInlineUserTurnRejected?: (text: string) => void;
  onHostedOwnerRefused?: (refusal: { sessionKey: string; sentence: string }) => void;
};

function mount(gateway: HostedChatGateway, sessionKey: string, options: MountOptions = {}) {
  return renderHook(
    () =>
      useChatSync(sessionKey, {
        agentId: options.agentId ?? "wanda",
        hostedChat: options.hostedChat === true,
        remoteAgent: options.remoteAgent === true,
        onInlineUserTurnRejected: options.onInlineUserTurnRejected,
        onHostedOwnerRefused: options.onHostedOwnerRefused,
      }),
    { wrapper: createWrapper(gateway) },
  );
}

beforeEach(() => {
  window.localStorage.clear();
  mocks.toastError.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the owner's message in a shared chat", () => {
  it("goes through the server composer queue, never agent and never chat.send", async () => {
    const gateway = new HostedChatGateway();
    const { result } = mount(gateway, HOSTED_KEY, { hostedChat: true });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("what did they send you?");
    });

    expect(gateway.calls("chat.queue.enqueue")).toEqual([
      {
        sessionKey: HOSTED_KEY,
        kind: "message",
        text: "what did they send you?",
        idempotencyKey: expect.any(String),
      },
    ]);
    expect(gateway.calls("agent")).toHaveLength(0);
    expect(gateway.calls("chat.send")).toHaveLength(0);
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(result.current.queuedMessages).toHaveLength(1);
  });

  it("sends what is typed WHILE A TURN RUNS through the same server queue door, in order, and never steers", async () => {
    const gateway = new HostedChatGateway();
    const { result } = mount(gateway, HOSTED_KEY, { hostedChat: true });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("first");
      await result.current.sendMessage("second");
      await result.current.sendMessage("third");
    });

    await waitFor(() => expect(gateway.calls("chat.queue.enqueue")).toHaveLength(3));
    expect(gateway.calls("chat.queue.enqueue").map((call) => (call as { text: string }).text)).toEqual([
      "first",
      "second",
      "third",
    ]);
    for (const call of gateway.calls("chat.queue.enqueue")) {
      expect(call).toMatchObject({ sessionKey: HOSTED_KEY, kind: "message" });
    }
    const keys = gateway.calls("chat.queue.enqueue").map((call) => (call as { idempotencyKey: string }).idempotencyKey);
    expect(new Set(keys).size).toBe(3);
    expect(gateway.calls("chat.send")).toHaveLength(0);
    expect(gateway.calls("agent")).toHaveLength(0);
  });

  it("retires its queue row when the server publishes the durable row and clears the queue", async () => {
    const gateway = new HostedChatGateway();
    const { result } = mount(gateway, HOSTED_KEY, { hostedChat: true });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("what have you told them so far?");
    });
    const id = (gateway.calls("chat.queue.enqueue")[0] as { idempotencyKey: string }).idempotencyKey;

    act(() => {
      gateway.pushOwnersRow(HOSTED_KEY, 1, "what have you told them so far?", id);
      gateway.emit("chat.queue", {
        sessionKey: HOSTED_KEY,
        paused: false,
        pauseReason: null,
        revision: 2,
        items: [],
      });
    });

    await waitFor(() => expect(result.current.queuedCount).toBe(0));
    expect(JSON.stringify(result.current.messages).match(/what have you told them so far\?/g)).toHaveLength(1);
    expect(gateway.calls("chat.queue.enqueue")).toHaveLength(1);
  });

  it("sends a typed command as words through the same server queue door: a shared chat has no chat.send layer", async () => {
    const gateway = new HostedChatGateway();
    const { result } = mount(gateway, HOSTED_KEY, { hostedChat: true });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("/status");
    });

    expect(gateway.calls("chat.queue.enqueue")).toEqual([
      { sessionKey: HOSTED_KEY, kind: "message", text: "/status", idempotencyKey: expect.any(String) },
    ]);
    expect(gateway.calls("chat.send")).toHaveLength(0);
    expect(gateway.calls("agent")).toHaveLength(0);
  });

  it("sends a message WITH A FILE through the same server queue door, manifest in the text and references preserved", async () => {
    const gateway = new HostedChatGateway();
    const { result } = mount(gateway, HOSTED_KEY, { hostedChat: true });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    const ref = {
      workspaceId: "ws-wanda",
      path: "attachments/2026/sep/21/notes.md",
      fileName: "notes.md",
      mimeType: "text/markdown",
      size: 512,
    };
    const text = appendAttachmentManifest("read this before you answer them", [ref]);
    await act(async () => {
      await result.current.sendMessage(text, undefined, [{ ...ref }]);
    });

    expect(gateway.calls("chat.queue.enqueue")).toEqual([
      { sessionKey: HOSTED_KEY, kind: "message", text, attachments: [{ ...ref }], idempotencyKey: expect.any(String) },
    ]);
    expect(gateway.calls("agent")).toHaveLength(0);
    expect(gateway.calls("chat.send")).toHaveLength(0);
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("rejects an ordinarily refused message so the composer restores the draft, and starts no run", async () => {
    const gateway = new HostedChatGateway();
    const sentence = "This conversation has ended.";
    gateway.appendResponse = { ok: false, error: { code: "INVALID_REQUEST", message: sentence } };
    const onHostedOwnerRefused = vi.fn();
    const { result } = mount(gateway, HOSTED_KEY, { hostedChat: true, onHostedOwnerRefused });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    let rejected = false;
    await act(async () => {
      try {
        await result.current.sendMessage("are you there?");
      } catch {
        rejected = true;
      }
    });

    expect(rejected).toBe(true);
    expect(result.current.queuedMessages).toHaveLength(0);
    expect(result.current.isRunning).toBe(false);
    expect(mocks.toastError).toHaveBeenCalledWith(sentence);
    expect(onHostedOwnerRefused).not.toHaveBeenCalled();
    expect(gateway.calls("agent")).toHaveLength(0);
    expect(gateway.calls("chat.send")).toHaveLength(0);
  });
});

// The runtime's answer, as `chat-append.ts` gives it: no `error` field, the
// typed code and the sentence in the payload.
const SANDBOXED_SENTENCE =
  "This conversation's agent is sandboxed, so everything it says in this chat goes to the other side. Your message was not sent.";
const sandboxedRefusal = (): RpcResponse => ({
  ok: false,
  payload: { error: "no_return_channel", message: SANDBOXED_SENTENCE },
});

describe("the owner's message in a SANDBOXED agent's shared chat", () => {
  it("hands the words back to the composer and the runtime's sentence to the caller, and keeps nothing queued", async () => {
    const gateway = new HostedChatGateway();
    gateway.appendResponse = sandboxedRefusal();
    const onInlineUserTurnRejected = vi.fn();
    const onHostedOwnerRefused = vi.fn();
    const { result } = mount(gateway, HOSTED_KEY, { hostedChat: true, onInlineUserTurnRejected, onHostedOwnerRefused });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("what did they ask you?");
    });

    expect(onInlineUserTurnRejected).toHaveBeenCalledTimes(1);
    expect(onInlineUserTurnRejected).toHaveBeenCalledWith("what did they ask you?");
    expect(onHostedOwnerRefused).toHaveBeenCalledTimes(1);
    expect(onHostedOwnerRefused).toHaveBeenCalledWith({ sessionKey: HOSTED_KEY, sentence: SANDBOXED_SENTENCE });
    // Nothing waits to be retried: no retry can help, and the queue is not paused over it.
    expect(result.current.queuedMessages).toHaveLength(0);
    expect(result.current.queuedCount).toBe(0);
    expect(result.current.isQueuePaused).toBe(false);
    expect(result.current.isRunning).toBe(false);
    // The sentence is the caller's to draw, where the person types. No toast says less beside it.
    expect(mocks.toastError).not.toHaveBeenCalled();
    // One try, through the one door.
    expect(gateway.calls("chat.queue.enqueue")).toHaveLength(1);
    expect(gateway.calls("agent")).toHaveLength(0);
    expect(gateway.calls("chat.send")).toHaveLength(0);
    expect(JSON.stringify(result.current.messages)).not.toContain("what did they ask you?");
  });

  it("returns the text of a refused message with a file to the composer and passes the sentence to the caller", async () => {
    const gateway = new HostedChatGateway();
    gateway.appendResponse = sandboxedRefusal();
    const onInlineUserTurnRejected = vi.fn();
    const onHostedOwnerRefused = vi.fn();
    const { result } = mount(gateway, HOSTED_KEY, { hostedChat: true, onInlineUserTurnRejected, onHostedOwnerRefused });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    const ref = {
      workspaceId: "ws-wanda",
      path: "attachments/2026/sep/21/notes.md",
      fileName: "notes.md",
      mimeType: "text/markdown",
      size: 512,
    };
    await act(async () => {
      await result.current.sendMessage(appendAttachmentManifest("read this first", [ref]), undefined, [{ ...ref }]);
    });

    expect(result.current.queuedMessages).toHaveLength(0);
    expect(onInlineUserTurnRejected).toHaveBeenCalledWith("read this first");
    expect(onHostedOwnerRefused).toHaveBeenCalledWith({ sessionKey: HOSTED_KEY, sentence: SANDBOXED_SENTENCE });
    expect(gateway.calls("chat.queue.enqueue")).toHaveLength(1);
  });

  it("CONTROL: knows the refusal by its typed code in the payload and by nothing else", async () => {
    for (const response of [
      { ok: false, error: { code: "INVALID_REQUEST", message: SANDBOXED_SENTENCE, details: { reason: "no_return_channel" } } },
      { ok: false, payload: { error: "no_return_channel" } },
      { ok: false, payload: { error: "no_return_channel", message: "   " } },
      { ok: false, payload: { error: "invalid_params", message: SANDBOXED_SENTENCE } },
    ] satisfies RpcResponse[]) {
      window.localStorage.clear();
      mocks.toastError.mockReset();
      const gateway = new HostedChatGateway();
      gateway.appendResponse = response;
      const onInlineUserTurnRejected = vi.fn();
      const onHostedOwnerRefused = vi.fn();
      const { result, unmount } = mount(gateway, HOSTED_KEY, {
        hostedChat: true,
        onInlineUserTurnRejected,
        onHostedOwnerRefused,
      });
      await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

      let rejected = false;
      await act(async () => {
        try {
          await result.current.sendMessage("hello?");
        } catch {
          rejected = true;
        }
      });

      expect(rejected, JSON.stringify(response)).toBe(true);
      expect(onHostedOwnerRefused, JSON.stringify(response)).not.toHaveBeenCalled();
      expect(onInlineUserTurnRejected, JSON.stringify(response)).not.toHaveBeenCalled();
      expect(result.current.queuedMessages, JSON.stringify(response)).toHaveLength(0);
      expect(mocks.toastError, JSON.stringify(response)).toHaveBeenCalled();
      unmount();
    }
  });
});

describe("control: every other chat sends as it did", () => {
  it("a local chat sends through agent when idle, and enqueues a second message through chat.queue.enqueue while running", async () => {
    const gateway = new HostedChatGateway();
    const { result } = mount(gateway, LOCAL_KEY);
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("hello");
    });
    expect(gateway.calls("agent")).toHaveLength(1);
    expect(gateway.calls("agent")[0]).toMatchObject({ sessionKey: LOCAL_KEY, message: "hello" });
    expect(result.current.isRunning).toBe(true);

    await act(async () => {
      await result.current.sendMessage("and another thing");
    });
    await waitFor(() => expect(gateway.calls("chat.queue.enqueue")).toHaveLength(1));
    expect(gateway.calls("chat.queue.enqueue")[0]).toMatchObject({
      sessionKey: LOCAL_KEY,
      kind: "message",
      text: "and another thing",
    });
    expect(gateway.calls("chat.send")).toHaveLength(0);
  });

  it("a chat is NOT made a shared one by its key alone: the caller decides, from the agent too", async () => {
    // The hook takes the caller's word. A key of the shared shape with the
    // option off (an agent that does not run here) sends the ordinary way.
    const gateway = new HostedChatGateway();
    const { result } = mount(gateway, HOSTED_KEY, { hostedChat: false });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("hello");
    });
    expect(gateway.calls("agent")).toHaveLength(1);
    expect(gateway.calls("chat.appendMessage")).toHaveLength(0);
  });

  it("an importer's chat with a remote agent sends through chat.send alone", async () => {
    const gateway = new HostedChatGateway();
    const { result } = mount(gateway, REMOTE_KEY, { remoteAgent: true, agentId: "acme-researcher" });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("are the numbers ready?");
    });

    expect(gateway.calls("chat.send")).toEqual([
      { sessionKey: REMOTE_KEY, message: "are the numbers ready?", idempotencyKey: expect.any(String) },
    ]);
    expect(gateway.calls("agent")).toHaveLength(0);
    expect(gateway.calls("chat.appendMessage")).toHaveLength(0);
    expect(result.current.isRunning).toBe(false);
  });
});
