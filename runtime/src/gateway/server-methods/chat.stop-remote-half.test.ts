/**
 * Both ways a person stops a turn ask the OTHER instance to stop too.
 *
 * In a chat whose work runs on another instance there is no local run, so the
 * local abort finds nothing and the only thing that stops anything is
 * `cancelA2aDirectChatTurns`. It had exactly one production caller,
 * `chat.abort`, and that wiring was pinned nowhere (the independent review of
 * C1b, B8); the stop command inside `chat.send` did not call it at all (B7), so
 * typing stop in a chat with an imported agent stopped nothing anywhere.
 *
 * The cancel itself has its own suite (`a2a/conversation/cancel.test.ts`). What
 * is pinned here is the wiring: each door calls it once, for the chat the
 * person is in, with the requester the LOCAL abort rule compares -- because the
 * remote half asks the same question of the device stamped on the task row, and
 * a door that passed nobody would let any device on this instance stop it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatAbortContext, invokeChatAbortHandler } from "./chat.abort.test-helpers.js";

const cancelRemoteHalf = vi.hoisted(() =>
  vi.fn(async (_params: { sessionKey: string; requester?: { connId?: string; deviceId?: string } }) => ({
    requested: 0,
    settled: 0,
    unreachable: 0,
    notYours: 0,
  })),
);

const idempotencyMocks = vi.hoisted(() => ({
  findDuplicateClientMessageId: vi.fn(async () => undefined),
  recordAcceptedClientMessageIds: vi.fn(),
}));

vi.mock("../../a2a/conversation/cancel.js", () => ({
  cancelA2aDirectChatTurns: cancelRemoteHalf,
}));

vi.mock("./client-message-idempotency.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  findDuplicateClientMessageId: idempotencyMocks.findDuplicateClientMessageId,
  recordAcceptedClientMessageIds: idempotencyMocks.recordAcceptedClientMessageIds,
}));

vi.mock("../session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (sessionKey: string) => ({
      cfg: {},
      storePath: "missing-sessions.json",
      entry: { sessionId: `session-for-${sessionKey}` },
      canonicalKey: sessionKey,
    }),
  };
});

const { chatHandlers } = await import("./chat.js");

/**
 * The chat the person is in. Which chat it is does not matter to the wiring, and
 * `chat.send` refuses an agent this bare config does not list, so it is the one
 * key the neighbouring abort suites use.
 */
const REMOTE_CHAT = "main";
const DEVICE = { connId: "conn-1", connect: { device: { id: "device-1" }, scopes: ["operator.write"] } };

afterEach(() => {
  cancelRemoteHalf.mockClear();
  idempotencyMocks.findDuplicateClientMessageId.mockReset();
  idempotencyMocks.findDuplicateClientMessageId.mockResolvedValue(undefined);
  idempotencyMocks.recordAcceptedClientMessageIds.mockReset();
});

describe("stopping a turn that runs on another instance", () => {
  it("asks the other instance from chat.abort, as the device that pressed Stop", async () => {
    const respond = vi.fn();
    await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context: createChatAbortContext(),
      request: { sessionKey: REMOTE_CHAT },
      client: DEVICE,
      respond,
    });

    expect(cancelRemoteHalf).toHaveBeenCalledTimes(1);
    expect(cancelRemoteHalf.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: REMOTE_CHAT,
      requester: { connId: "conn-1", deviceId: "device-1" },
    });
  });

  it("asks the other instance from the stop command too, as the same requester", async () => {
    const respond = vi.fn();
    await chatHandlers["chat.send"]({
      params: { sessionKey: REMOTE_CHAT, message: "/stop", idempotencyKey: "idem-stop-remote" },
      respond,
      context: createChatAbortContext({ dedupe: new Map() }) as never,
      req: {} as never,
      client: DEVICE as never,
      isWebchatConnect: () => false,
    });

    // The person is answered whether or not anything local was running: there
    // never is, in a chat whose agent runs elsewhere.
    expect(respond.mock.calls.at(-1)?.[0]).toBe(true);
    expect(cancelRemoteHalf).toHaveBeenCalledTimes(1);
    expect(cancelRemoteHalf.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: REMOTE_CHAT,
      requester: { connId: "conn-1", deviceId: "device-1" },
    });
  });

  it("asks nothing for an ordinary message, which is every other send", async () => {
    // The inversion. Without it the case above passes against a `chat.send`
    // that cancels the remote half of every chat on every message. A blank
    // message, because it is refused before any run is prepared and this file
    // stands up no runner; what matters is that it went through the same
    // handler and is not the stop command.
    const respond = vi.fn();
    await chatHandlers["chat.send"]({
      params: { sessionKey: REMOTE_CHAT, message: "   ", idempotencyKey: "idem-not-a-stop" },
      respond,
      context: createChatAbortContext({ dedupe: new Map() }) as never,
      req: {} as never,
      client: DEVICE as never,
      isWebchatConnect: () => false,
    });

    expect(cancelRemoteHalf).not.toHaveBeenCalled();
  });
});
