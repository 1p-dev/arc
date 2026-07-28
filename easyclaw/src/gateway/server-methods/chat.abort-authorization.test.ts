import { describe, expect, it, vi } from "vitest";
import {
  clearFollowupQueue,
  enqueueFollowupRun,
  isQueuedFollowupCancelledError,
  type FollowupRun,
} from "../../auto-reply/reply/queue.js";
import {
  createActiveRun,
  createChatAbortContext,
  invokeChatAbortHandler,
} from "./chat.abort.test-helpers.js";
import { chatHandlers } from "./chat.js";

async function invokeSingleRunAbort({
  context,
  runId = "run-1",
  connId,
  deviceId,
  scopes,
}: {
  context: ReturnType<typeof createChatAbortContext>;
  runId?: string;
  connId: string;
  deviceId: string;
  scopes: string[];
}) {
  return await invokeChatAbortHandler({
    handler: chatHandlers["chat.abort"],
    context,
    request: { sessionKey: "main", runId },
    client: {
      connId,
      connect: { device: { id: deviceId }, scopes },
    },
  });
}

function createSingleAbortContext() {
  return createChatAbortContext({
    chatAbortControllers: new Map([
      [
        "run-1",
        createActiveRun("main", { owner: { connId: "conn-owner", deviceId: "dev-owner" } }),
      ],
    ]),
  });
}

describe("chat.abort authorization", () => {
  const queueKey = "agent:main:main";

  function queueDeferredRun(runId: string, settle: (error?: unknown) => void) {
    enqueueFollowupRun(
      queueKey,
      {
        prompt: "queued browser message",
        enqueuedAt: Date.now(),
        deferredDispatch: { runId, settle },
        run: {
          agentId: "main",
          agentDir: "/tmp",
          sessionId: "session-main",
          sessionKey: "main",
          sessionFile: "/tmp/session.jsonl",
          workspaceDir: "/tmp",
          config: {},
          provider: "anthropic",
          model: "test",
          timeoutMs: 1_000,
          blockReplyBreak: "message_end",
        },
      } as FollowupRun,
      { mode: "steer", debounceMs: 0 },
    );
  }

  it("rejects explicit run aborts from other clients", async () => {
    const context = createSingleAbortContext();

    const respond = await invokeSingleRunAbort({
      context,
      connId: "conn-other",
      deviceId: "dev-other",
      scopes: ["operator.write"],
    });

    const [ok, payload, error] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(false);
    expect(payload).toBeUndefined();
    expect(error).toMatchObject({ code: "INVALID_REQUEST", message: "unauthorized" });
    expect(context.chatAbortControllers.has("run-1")).toBe(true);
  });

  it("allows the same paired device to abort after reconnecting", async () => {
    const context = createChatAbortContext({
      chatAbortControllers: new Map([
        ["run-1", createActiveRun("main", { owner: { connId: "conn-old", deviceId: "dev-1" } })],
      ]),
    });

    const respond = await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey: "main", runId: "run-1" },
      client: {
        connId: "conn-new",
        connect: { device: { id: "dev-1" }, scopes: ["operator.write"] },
      },
    });

    const [ok, payload] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ aborted: true, runIds: ["run-1"] });
    expect(context.chatAbortControllers.has("run-1")).toBe(false);
  });

  it("cancels a pending next-turn item without aborting it as a started run", async () => {
    const settle = vi.fn();
    queueDeferredRun("queued-run", settle);
    const queuedEntry = createActiveRun("main", {
      owner: { connId: "conn-owner", deviceId: "dev-owner" },
    });
    const context = createChatAbortContext({
      chatAbortControllers: new Map([["queued-run", queuedEntry]]),
    });

    try {
      const respond = await invokeSingleRunAbort({
        context,
        runId: "queued-run",
        connId: "conn-owner",
        deviceId: "dev-owner",
        scopes: ["operator.write"],
      });

      const [ok, payload] = respond.mock.calls.at(-1) ?? [];
      expect(ok).toBe(true);
      expect(payload).toMatchObject({ aborted: false, cancelled: true });
      expect(queuedEntry.controller.signal.aborted).toBe(false);
      expect(context.chatAbortControllers.has("queued-run")).toBe(false);
      expect(isQueuedFollowupCancelledError(settle.mock.calls[0]?.[0])).toBe(true);
      expect(settle.mock.calls[0]?.[0]).toMatchObject({ disposition: "cancelled" });
    } finally {
      clearFollowupQueue(queueKey);
    }
  });

  it("pauses owned pending follow-ups when Stop aborts the active run", async () => {
    const settle = vi.fn();
    queueDeferredRun("queued-run", settle);
    const activeEntry = createActiveRun("main", {
      owner: { connId: "conn-owner", deviceId: "dev-owner" },
    });
    const queuedEntry = createActiveRun("main", {
      owner: { connId: "conn-owner", deviceId: "dev-owner" },
    });
    const context = createChatAbortContext({
      chatAbortControllers: new Map([
        ["active-run", activeEntry],
        ["queued-run", queuedEntry],
      ]),
    });

    try {
      const respond = await invokeSingleRunAbort({
        context,
        runId: "active-run",
        connId: "conn-owner",
        deviceId: "dev-owner",
        scopes: ["operator.write"],
      });

      const [ok, payload] = respond.mock.calls.at(-1) ?? [];
      expect(ok).toBe(true);
      expect(payload).toMatchObject({
        aborted: true,
        cancelled: false,
        pausedRunIds: ["queued-run"],
        runIds: ["active-run"],
      });
      expect(activeEntry.controller.signal.aborted).toBe(true);
      expect(queuedEntry.controller.signal.aborted).toBe(false);
      expect(settle.mock.calls[0]?.[0]).toMatchObject({ disposition: "paused" });
    } finally {
      clearFollowupQueue(queueKey);
    }
  });

  it("only aborts session-scoped runs owned by the requester", async () => {
    const context = createChatAbortContext({
      chatAbortControllers: new Map([
        ["run-mine", createActiveRun("main", { owner: { deviceId: "dev-1" } })],
        ["run-other", createActiveRun("main", { owner: { deviceId: "dev-2" } })],
      ]),
    });

    const respond = await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey: "main" },
      client: {
        connId: "conn-1",
        connect: { device: { id: "dev-1" }, scopes: ["operator.write"] },
      },
    });

    const [ok, payload] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ aborted: true, runIds: ["run-mine"] });
    expect(context.chatAbortControllers.has("run-mine")).toBe(false);
    expect(context.chatAbortControllers.has("run-other")).toBe(true);
  });

  it("allows operator.admin clients to bypass owner checks", async () => {
    const context = createSingleAbortContext();

    const respond = await invokeSingleRunAbort({
      context,
      connId: "conn-admin",
      deviceId: "dev-admin",
      scopes: ["operator.admin"],
    });

    const [ok, payload] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ aborted: true, runIds: ["run-1"] });
  });
});
