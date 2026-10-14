import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  GatewayRequestContext,
  GatewayRequestHandlers,
  GatewayRequestOptions,
  RespondFn,
} from "./server-methods/types.js";

const state = vi.hoisted(() => ({
  persist: vi.fn(),
}));

vi.mock("./chat-request-failure.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./chat-request-failure.js")>();
  return {
    ...original,
    persistChatRequestFailureInSessionLane: state.persist,
  };
});

const { handleGatewayRequest } = await import("./server-methods.js");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function requestOptions(
  respond: ReturnType<typeof vi.fn>,
): GatewayRequestOptions & { extraHandlers: GatewayRequestHandlers } {
  return {
    req: {
      type: "req" as const,
      id: "request-1",
      method: "agent",
      params: {
        sessionKey: "agent:main:aa:test",
        message: "hello",
        attachments: [{ fileName: "brief.pdf", content: "base64-secret" }],
        idempotencyKey: "turn-1",
      },
    },
    client: {
      connect: {
        role: "operator" as const,
        scopes: ["operator.write"],
        client: { id: "player-one-control-ui", mode: "backend" },
      },
    } as unknown as GatewayRequestOptions["client"],
    isWebchatConnect: () => true,
    respond: respond as RespondFn,
    context: {
      logGateway: { warn: vi.fn() },
    } as unknown as GatewayRequestContext,
    extraHandlers: {
      agent: ({ respond: reject }) => {
        reject(false, undefined, { code: "UNAVAILABLE", message: "request rejected" });
      },
    },
  };
}

describe("chat request rejection persistence", () => {
  beforeEach(() => {
    state.persist.mockReset();
  });

  it("does not release the rejection response before the durable append settles", async () => {
    const gate = deferred<{ ok: true; recorded: true }>();
    state.persist.mockReturnValueOnce(gate.promise);
    const respond = vi.fn();

    const request = handleGatewayRequest(requestOptions(respond));
    await vi.waitFor(() => expect(state.persist).toHaveBeenCalledTimes(1));
    expect(respond).not.toHaveBeenCalled();
    expect(state.persist).toHaveBeenCalledWith({
      sessionKey: "agent:main:aa:test",
      message: "hello\nAttachments: brief.pdf",
      idempotencyKey: "turn-1",
      clientMessageId: "turn-1",
      provenance: { kind: "external_user", sourceChannel: "webchat" },
      rawError: "request rejected",
    });
    expect(JSON.stringify(state.persist.mock.calls[0]?.[0])).not.toContain("base64-secret");

    gate.resolve({ ok: true, recorded: true });
    await request;
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message: "request rejected",
        details: { chatFailurePersisted: true },
      }),
      undefined,
    );
  });

  it("marks a response when the gateway could not create the transcript row", async () => {
    state.persist.mockResolvedValueOnce({ ok: false, error: "session id not resolved" });
    const respond = vi.fn();

    await handleGatewayRequest(requestOptions(respond));
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));

    expect(respond.mock.calls[0]?.[2]).toMatchObject({
      message: "request rejected",
      details: { chatFailurePersisted: false },
    });
  });

  it("never sends an inline-turn rejection through generic body persistence", async () => {
    const respond = vi.fn();
    const options = requestOptions(respond);
    options.extraHandlers.agent = ({ respond: reject }) => {
      reject(false, undefined, {
        code: "INVALID_REQUEST",
        message: "Inline user text is too large.",
        details: {
          inlineUserTurnRejected: true,
          code: "inline_user_turn_rejected",
          attemptedBytes: 30_721,
          limitBytes: 30_720,
        },
      });
    };

    await handleGatewayRequest(options);

    expect(state.persist).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        details: expect.objectContaining({ inlineUserTurnRejected: true }),
      }),
      undefined,
    );
  });

  it("never persists a message refused at a hosted chat's door", async () => {
    // Persisting it left a person's row in a chat another instance writes in,
    // answered by nobody. The next turn there read it as a run that had died
    // and wrote "Response interrupted" with nothing having restarted, and the
    // agent took the row for the other instance's words. It is handed back to
    // the composer unwritten instead: `chatFailurePersisted` is absent.
    const respond = vi.fn();
    const options = requestOptions(respond);
    options.extraHandlers.agent = ({ respond: reject }) => {
      reject(false, undefined, {
        code: "INVALID_REQUEST",
        message: "That conversation was started by another instance, and this way in is not open to it.",
        details: { reason: "no_return_channel" },
      });
    };

    await handleGatewayRequest(options);

    expect(state.persist).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ details: { reason: "no_return_channel" } }),
      undefined,
    );
  });

  it("never persists an oversized body even when an earlier failure is untyped", async () => {
    const respond = vi.fn();
    const options = requestOptions(respond);
    (options.req.params as { message: string }).message = "private".repeat(5_000);

    await handleGatewayRequest(options);

    expect(state.persist).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: "request rejected" }),
      undefined,
    );
  });

  it("persists a valid chat handler throw before responding", async () => {
    const gate = deferred<{ ok: true; recorded: true }>();
    state.persist.mockReturnValueOnce(gate.promise);
    const respond = vi.fn();
    const options = requestOptions(respond);
    options.extraHandlers.agent = () => {
      throw new Error("handler failed before responding");
    };

    const request = handleGatewayRequest(options);
    await vi.waitFor(() => expect(state.persist).toHaveBeenCalledTimes(1));
    expect(respond).not.toHaveBeenCalled();
    expect(state.persist).toHaveBeenCalledWith({
      sessionKey: "agent:main:aa:test",
      message: "hello\nAttachments: brief.pdf",
      idempotencyKey: "turn-1",
      clientMessageId: "turn-1",
      provenance: { kind: "external_user", sourceChannel: "webchat" },
      rawError: "handler failed before responding",
    });

    gate.resolve({ ok: true, recorded: true });
    await request;
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "UNAVAILABLE",
        message: "handler failed before responding",
        details: { chatFailurePersisted: true },
      }),
      undefined,
    );
  });
});
