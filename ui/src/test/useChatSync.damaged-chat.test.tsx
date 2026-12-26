/** @vitest-environment jsdom */

/**
 * A chat whose stored settings the runtime can't read: the hook learns it from the answers that open the chat and from
 * a refused send, takes no setting from an answer that carries the mark, and lets go of it once the chat is reset.
 */

import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { useChatSync } from "@/hooks/useChatSync";
import { readDamagedChat, readDamagedChatRefusal } from "@/lib/damaged-chat";
import { SendPreAcceptError } from "@/lib/server-composer-queue";

const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));

type RpcResponse = { ok: boolean; payload?: unknown; error?: unknown };

const KEY = "agent:shop-coder:aa:chat-1";
const TEXT = "Arc can't read this chat's settings, so it didn't run. Start a new chat to carry on.";

function refusal(replaceable: boolean): RpcResponse {
  return {
    ok: false,
    error: { code: "INVALID_REQUEST", message: TEXT, details: { reason: "chat_settings_damaged", replaceable } },
  };
}

const HEALTHY_ACTIVITY = {
  status: null,
  activeRunId: null,
  providerOverride: "openai",
  modelOverride: "gpt-6-sol",
  sessionActivity: { state: "idle", active: false },
};

class DamagedChatGateway {
  status = "connected";
  error = null;
  httpBaseUrl = "mock://gateway";
  snapshot = null;
  serverInfo = null;
  features = { methods: ["sessions.messages.open", "chat.history.page"], events: [] as string[] };
  damaged: { replaceable: boolean } | null = null;
  /** The runtime still finds the damaged chat's messages, so it opens like any other, with the mark in `activity`. */
  messagesKnown = false;
  paused = false;
  /** Answers for one method in place of the ones below. */
  answers = new Map<string, () => RpcResponse>();
  private subs = new Map<string, Set<(payload: unknown) => void>>();

  private page() {
    return {
      sessionId: "session-1",
      messages: [{ role: "assistant", content: "Hello", __playerOne: { id: "m1", seq: 1 } }],
      hasMore: false,
      oldestSeq: 1,
      latestSeq: 1,
      totalCount: 1,
      lineage: "lineage-1",
      throughSeq: 1,
      rev: "rev-1",
    };
  }

  request = vi.fn(async (method: string, params: Record<string, unknown> = {}): Promise<RpcResponse> => {
    const own = this.answers.get(method);
    if (own) return own();
    const mark = this.damaged ? { settingsDamaged: this.damaged } : {};
    const queue = { sessionKey: KEY, revision: 1, paused: this.paused, pauseReason: this.paused ? "user" : null, items: [] };
    if (method === "sessions.messages.open") {
      if (this.damaged && !this.messagesKnown) {
        return { ok: true, payload: { subscribed: true, key: params.key, sessionPending: true, composerQueue: queue, ...mark } };
      }
      const history = this.page();
      return {
        ok: true,
        payload: { subscribed: true, key: params.key, history, activity: { ...HEALTHY_ACTIVITY, ...mark }, composerQueue: queue, watermark: history },
      };
    }
    if (method === "chat.history.page") {
      return this.damaged && !this.messagesKnown
        ? { ok: false, error: { code: "INVALID_REQUEST", message: `No session for ${KEY}`, details: { reason: "session_not_found" } } }
        : { ok: true, payload: this.page() };
    }
    if (method === "chat.activity") return { ok: true, payload: { ...HEALTHY_ACTIVITY, ...mark } };
    if (method === "agent") return { ok: true, payload: { runId: "run-1" } };
    return { ok: true, payload: {} };
  });

  on(event: string, handler: (payload: unknown) => void) {
    if (!this.subs.has(event)) this.subs.set(event, new Set());
    this.subs.get(event)!.add(handler);
    return () => this.subs.get(event)?.delete(handler);
  }
  onStatus() {
    return () => {};
  }
  emit(event: string, payload: unknown) {
    for (const handler of [...(this.subs.get(event) ?? [])]) handler(payload);
  }
}

let gw: DamagedChatGateway;

function mount() {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <GatewayContext.Provider value={gw as never}>{children}</GatewayContext.Provider>
  );
  return renderHook(({ key }) => useChatSync(key, { agentId: "shop-coder" }), { wrapper, initialProps: { key: KEY } });
}

async function openChat() {
  const view = mount();
  await waitFor(() => expect(view.result.current.initialHistoryReady).toBe(true));
  return view;
}

async function sendAndCatch(send: () => Promise<unknown>): Promise<unknown> {
  let caught: unknown;
  await act(async () => {
    caught = await send().then(
      () => undefined,
      (error: unknown) => error,
    );
  });
  return caught;
}

beforeEach(() => {
  vi.clearAllMocks();
  gw = new DamagedChatGateway();
});
afterEach(() => vi.useRealTimers());

describe("the marks", () => {
  it("are read by their type, and never offer a new chat unless the runtime says so", () => {
    expect(readDamagedChat({ settingsDamaged: { replaceable: true } })).toEqual({ replaceable: true });
    expect(readDamagedChat({ settingsDamaged: {} })).toEqual({ replaceable: false });
    expect(readDamagedChat({ status: null })).toBeNull();
    expect(readDamagedChat(null)).toBeNull();
    expect(readDamagedChatRefusal(refusal(true).error)).toEqual({ replaceable: true, message: TEXT });
    expect(readDamagedChatRefusal({ code: "INVALID_REQUEST", message: TEXT })).toBeNull();
  });
});

describe("opening a damaged chat", () => {
  it.each([true, false])("knows it from the open itself, before any send (replaceable: %s)", async (replaceable) => {
    gw.damaged = { replaceable };
    const { result } = await openChat();
    expect(result.current.damagedChat).toEqual({ replaceable });
    expect(result.current.sessionNotFound).toBe(false);
    expect(result.current.modelOverride).toBeNull();
  });

  it("keeps its old messages when the runtime finds them, and still takes no model from the answer", async () => {
    gw.damaged = { replaceable: false };
    gw.messagesKnown = true;
    const { result } = await openChat();
    expect(result.current.damagedChat).toEqual({ replaceable: false });
    expect(JSON.stringify(result.current.messages)).toContain("Hello");
    expect(result.current.modelOverride).toBeNull();
  });

  it("knows it on a runtime without the atomic open, where its history reads as gone", async () => {
    gw.features = { methods: ["chat.history.page"], events: [] };
    gw.damaged = { replaceable: true };
    const { result } = await openChat();
    expect(result.current.damagedChat).toEqual({ replaceable: true });
    expect(result.current.sessionNotFound).toBe(false);
  });

  it("says nothing of a healthy chat, and keeps its model", async () => {
    const { result } = await openChat();
    expect(result.current.damagedChat).toBeNull();
    expect(result.current.modelOverride).toBe("openai/gpt-6-sol");
  });

  it("doesn't carry over to the next chat", async () => {
    gw.damaged = { replaceable: true };
    const { result, rerender } = await openChat();
    gw.damaged = null;
    rerender({ key: "agent:shop-coder:aa:chat-2" });
    expect(result.current.damagedChat).toBeNull();
  });
});

describe("a send to a damaged chat", () => {
  it("is thrown back with no toast, no row left behind, and the mark set", async () => {
    const { result } = await openChat();
    gw.answers.set("agent", () => refusal(true));

    const error = await sendAndCatch(() => result.current.sendMessage("Fix the build"));

    expect(error).toBeInstanceOf(SendPreAcceptError);
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(result.current.damagedChat).toEqual({ replaceable: true });
    expect(result.current.isRunning).toBe(false);
    expect(JSON.stringify(result.current.messages)).not.toContain("Fix the build");
  });

  it("does the same for a slash command", async () => {
    const { result } = await openChat();
    gw.answers.set("chat.send", () => refusal(false));

    const error = await sendAndCatch(() => result.current.sendMessage("/status"));

    expect(error).toBeInstanceOf(SendPreAcceptError);
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(result.current.damagedChat).toEqual({ replaceable: false });
  });

  it("does the same for a message that has to queue", async () => {
    gw.paused = true;
    const { result } = await openChat();
    await waitFor(() => expect(result.current.isQueuePaused).toBe(true));
    gw.answers.set("chat.queue.enqueue", () => refusal(true));

    const error = await sendAndCatch(() => result.current.sendMessage("And the tests"));

    expect(error).toBeInstanceOf(SendPreAcceptError);
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(result.current.damagedChat).toEqual({ replaceable: true });
    expect(result.current.queuedMessages).toHaveLength(0);
  });

  it("leaves every other refusal as it was", async () => {
    const { result } = await openChat();
    gw.answers.set("agent", () => ({ ok: false, error: { code: "INVALID_REQUEST", message: "Claude Code unavailable right now." } }));

    const error = await sendAndCatch(() => result.current.sendMessage("Fix the build"));

    expect(error).toBeInstanceOf(SendPreAcceptError);
    expect(mocks.toastError).toHaveBeenCalledWith("Claude Code unavailable right now.");
    expect(result.current.damagedChat).toBeNull();
  });
});

describe("after the chat is reset", () => {
  it("lets go of the mark when the reset is announced", async () => {
    gw.damaged = { replaceable: false };
    const { result } = await openChat();
    expect(result.current.damagedChat).toEqual({ replaceable: false });

    gw.damaged = null;
    await act(async () => gw.emit("sessions.changed", { sessionKey: KEY, reason: "reset" }));

    await waitFor(() => expect(result.current.damagedChat).toBeNull());
  });
});
