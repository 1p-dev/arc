import { beforeEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../protocol/client-info.js";
import type { GatewayRequestContext } from "./types.js";

const state = vi.hoisted(() => ({
  dispatchInboundMessage: vi.fn(),
  persistChatRequestFailureInSessionLane: vi.fn(),
}));

vi.mock("../../auto-reply/dispatch.js", () => ({
  dispatchInboundMessage: state.dispatchInboundMessage,
}));

vi.mock("../session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (rawKey: string) => ({
      cfg: { session: { mainKey: "main" } },
      storePath: "/tmp/sessions.json",
      entry: { sessionId: "session-1" },
      canonicalKey: rawKey,
    }),
  };
});

vi.mock("../chat-request-failure.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../chat-request-failure.js")>();
  return {
    ...original,
    persistChatRequestFailureInSessionLane: state.persistChatRequestFailureInSessionLane,
  };
});

const { chatHandlers } = await import("./chat.js");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function createContext(onErrorBroadcast: () => void): GatewayRequestContext {
  return {
    broadcast: vi.fn((event: string, payload: { state?: string }) => {
      if (event === "chat" && payload.state === "error") {
        onErrorBroadcast();
      }
    }),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    removeChatRun: vi.fn(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn() },
  } as unknown as GatewayRequestContext;
}

function invokeChatSend(params: {
  runId: string;
  context: GatewayRequestContext;
  respond: ReturnType<typeof vi.fn>;
}) {
  return chatHandlers["chat.send"]({
    params: {
      sessionKey: "main",
      message: "Review this",
      idempotencyKey: params.runId,
    },
    respond: params.respond as never,
    req: { type: "req", id: params.runId, method: "chat.send" },
    client: {
      connId: "connection-1",
      connect: {
        client: {
          id: GATEWAY_CLIENT_NAMES.CONTROL_UI,
          mode: GATEWAY_CLIENT_MODES.BACKEND,
          version: "test",
          platform: "test",
        },
        scopes: ["operator.write"],
      },
    } as never,
    isWebchatConnect: () => true,
    context: params.context,
  });
}

describe("chat.send server failure persistence", () => {
  beforeEach(() => {
    state.dispatchInboundMessage.mockReset();
    state.persistChatRequestFailureInSessionLane.mockReset();
  });

  it("waits for persistence before broadcasting an asynchronous dispatch rejection", async () => {
    const order: string[] = [];
    const persistence = deferred<{ ok: true; recorded: true }>();
    state.dispatchInboundMessage.mockRejectedValueOnce(new Error("asynchronous dispatch failed"));
    state.persistChatRequestFailureInSessionLane.mockImplementationOnce(() => {
      order.push("persist:start");
      return persistence.promise;
    });
    const context = createContext(() => order.push("broadcast:error"));
    const respond = vi.fn((ok: boolean) => order.push(ok ? "respond:accepted" : "respond:error"));

    await invokeChatSend({ runId: "chat-async-failure", context, respond });
    await vi.waitFor(() =>
      expect(state.persistChatRequestFailureInSessionLane).toHaveBeenCalledTimes(1),
    );

    expect(state.persistChatRequestFailureInSessionLane).toHaveBeenCalledWith({
      sessionKey: "main",
      message: "Review this",
      idempotencyKey: "chat-async-failure",
      clientMessageId: "chat-async-failure",
      provenance: { kind: "external_user", sourceChannel: "webchat" },
      rawError: "asynchronous dispatch failed",
    });
    expect(order).toEqual(["respond:accepted", "persist:start"]);
    expect(context.broadcast).not.toHaveBeenCalled();

    persistence.resolve({ ok: true, recorded: true });
    await vi.waitFor(() => expect(context.broadcast).toHaveBeenCalledTimes(1));
    expect(order).toEqual(["respond:accepted", "persist:start", "broadcast:error"]);
  });

  it("waits for persistence before broadcasting and responding to a synchronous throw", async () => {
    const order: string[] = [];
    const persistence = deferred<{ ok: true; recorded: true }>();
    state.dispatchInboundMessage.mockImplementationOnce(() => {
      throw new Error("synchronous dispatch failed");
    });
    state.persistChatRequestFailureInSessionLane.mockImplementationOnce(() => {
      order.push("persist:start");
      return persistence.promise;
    });
    const context = createContext(() => order.push("broadcast:error"));
    const respond = vi.fn((ok: boolean) => order.push(ok ? "respond:accepted" : "respond:error"));

    const send = invokeChatSend({ runId: "chat-sync-failure", context, respond });
    await vi.waitFor(() =>
      expect(state.persistChatRequestFailureInSessionLane).toHaveBeenCalledTimes(1),
    );

    expect(order).toEqual(["respond:accepted", "persist:start"]);
    expect(context.broadcast).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledTimes(1);

    persistence.resolve({ ok: true, recorded: true });
    await send;
    expect(order).toEqual([
      "respond:accepted",
      "persist:start",
      "broadcast:error",
      "respond:error",
    ]);
    expect(respond.mock.calls[1]).toEqual([
      false,
      expect.objectContaining({ runId: "chat-sync-failure", status: "error" }),
      expect.objectContaining({ code: "UNAVAILABLE" }),
      expect.objectContaining({ runId: "chat-sync-failure" }),
    ]);
    expect(context.chatAbortControllers.has("chat-sync-failure")).toBe(false);
  });

  it("treats queued follow-up cancellation as control flow, not a chat failure", async () => {
    const cancellation = Object.assign(new Error("Queued follow-up cancelled"), {
      code: "queued_followup_cancelled",
      runId: "chat-cancelled-followup",
      disposition: "cancelled",
    });
    state.dispatchInboundMessage.mockRejectedValueOnce(cancellation);
    const context = createContext(() => undefined);
    const respond = vi.fn();

    await invokeChatSend({
      runId: "chat-cancelled-followup",
      context,
      respond,
    });

    await vi.waitFor(() => {
      expect(context.broadcast).toHaveBeenCalledWith(
        "chat",
        expect.objectContaining({
          runId: "chat-cancelled-followup",
          sessionKey: "main",
          state: "cancelled",
        }),
      );
    });
    expect(state.persistChatRequestFailureInSessionLane).not.toHaveBeenCalled();
    expect(context.dedupe.get("chat:chat-cancelled-followup")).toMatchObject({
      ok: true,
      payload: {
        runId: "chat-cancelled-followup",
        status: "cancelled",
      },
    });
  });

  it("leaves a paused follow-up resumable with the same stable client ID", async () => {
    const cancellation = Object.assign(new Error("Queued follow-up paused"), {
      code: "queued_followup_cancelled",
      runId: "chat-paused-followup",
      disposition: "paused",
    });
    state.dispatchInboundMessage.mockRejectedValueOnce(cancellation);
    const context = createContext(() => undefined);
    const respond = vi.fn();

    await invokeChatSend({
      runId: "chat-paused-followup",
      context,
      respond,
    });

    await vi.waitFor(() => {
      expect(context.broadcast).toHaveBeenCalledWith(
        "chat",
        expect.objectContaining({
          runId: "chat-paused-followup",
          sessionKey: "main",
          state: "paused",
        }),
      );
    });
    expect(state.persistChatRequestFailureInSessionLane).not.toHaveBeenCalled();
    expect(context.dedupe.has("chat:chat-paused-followup")).toBe(false);
  });
});
