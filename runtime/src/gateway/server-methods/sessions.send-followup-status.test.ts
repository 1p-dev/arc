import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext, RespondFn } from "./types.js";

const loadSessionEntryMock = vi.fn();
const readSessionMessagesMock = vi.fn();
const loadGatewaySessionRowMock = vi.fn();
const getSubagentRunByChildSessionKeyMock = vi.fn();
const replaceSubagentRunAfterSteerMock = vi.fn();
const chatSendMock = vi.fn();

vi.mock("../session-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...actual,
    loadSessionEntry: (...args: unknown[]) => loadSessionEntryMock(...args),
    readSessionMessages: (...args: unknown[]) => readSessionMessagesMock(...args),
    loadGatewaySessionRow: (...args: unknown[]) => loadGatewaySessionRowMock(...args),
  };
});

vi.mock("../../agents/subagent-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/subagent-registry.js")>();
  return {
    ...actual,
    getSubagentRunByChildSessionKey: (...args: unknown[]) =>
      getSubagentRunByChildSessionKeyMock(...args),
    replaceSubagentRunAfterSteer: (...args: unknown[]) => replaceSubagentRunAfterSteerMock(...args),
  };
});

vi.mock("./chat.js", () => ({
  chatHandlers: {
    "chat.send": (...args: unknown[]) => chatSendMock(...args),
  },
}));

import { sessionsHandlers } from "./sessions.js";

describe("sessions.send completed subagent follow-up status", () => {
  beforeEach(() => {
    loadSessionEntryMock.mockReset();
    readSessionMessagesMock.mockReset();
    loadGatewaySessionRowMock.mockReset();
    getSubagentRunByChildSessionKeyMock.mockReset();
    replaceSubagentRunAfterSteerMock.mockReset();
    chatSendMock.mockReset();
  });

  it("reactivates completed subagent sessions before broadcasting sessions.changed", async () => {
    const childSessionKey = "agent:main:subagent:followup";
    const completedRun = {
      runId: "run-old",
      childSessionKey,
      controllerSessionKey: "agent:main:main",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "initial task",
      cleanup: "keep" as const,
      createdAt: 1,
      startedAt: 2,
      endedAt: 3,
      outcome: { status: "ok" as const },
    };

    loadSessionEntryMock.mockReturnValue({
      cfg: { agents: { list: [{ id: "main", default: true }] } },
      canonicalKey: childSessionKey,
      storePath: "/tmp/sessions.json",
      entry: { sessionId: "sess-followup" },
    });
    readSessionMessagesMock.mockReturnValue([]);
    getSubagentRunByChildSessionKeyMock.mockReturnValue(completedRun);
    replaceSubagentRunAfterSteerMock.mockReturnValue(true);
    loadGatewaySessionRowMock.mockReturnValue({
      status: "running",
      startedAt: 123,
      endedAt: undefined,
      runtimeMs: 10,
    });
    chatSendMock.mockImplementation(async ({ respond }: { respond: RespondFn }) => {
      respond(true, { runId: "run-new", status: "started" }, undefined, undefined);
    });

    const broadcastToConnIds = vi.fn();
    const respondMock = vi.fn();
    const respond = respondMock as unknown as RespondFn;
    const context = {
      chatAbortControllers: new Map(),
      broadcastToConnIds,
      getSessionEventSubscriberConnIds: () => new Set(["conn-1"]),
    } as unknown as GatewayRequestContext;

    await sessionsHandlers["sessions.send"]({
      req: { id: "req-1" } as never,
      params: {
        key: childSessionKey,
        message: "follow-up",
        idempotencyKey: "run-new",
      },
      respond,
      context,
      client: null,
      isWebchatConnect: () => false,
    });

    expect(respondMock).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        runId: "run-new",
        status: "started",
      }),
      undefined,
      undefined,
    );
    expect(respondMock.mock.calls[0]?.[1]).not.toHaveProperty("messageSeq");
    expect(replaceSubagentRunAfterSteerMock).toHaveBeenCalledWith({
      previousRunId: "run-old",
      nextRunId: "run-new",
      fallback: completedRun,
      runTimeoutSeconds: 0,
    });
    expect(broadcastToConnIds).toHaveBeenCalledWith(
      "sessions.changed",
      expect.objectContaining({
        sessionKey: childSessionKey,
        reason: "send",
        status: "running",
        startedAt: 123,
        endedAt: undefined,
      }),
      new Set(["conn-1"]),
      { dropIfSlow: true },
    );
  });

  it.each(["sessions.send", "sessions.steer"] as const)(
    "rejects %s for a reserved Engram session before sending or interrupting",
    async (method) => {
      const engramSessionKey = "agent:engram:sleep:memory-space";
      loadSessionEntryMock.mockReturnValue({
        cfg: { agents: { list: [{ id: "main", default: true }, { id: "engram" }] } },
        canonicalKey: engramSessionKey,
        storePath: "/tmp/sessions.json",
        entry: { sessionId: "sess-engram" },
      });

      const respondMock = vi.fn();
      const abortMock = vi.fn();
      const context = {
        chatAbortControllers: new Map([
          ["run-engram", { abort: abortMock, sessionId: "sess-engram" }],
        ]),
      } as unknown as GatewayRequestContext;

      await sessionsHandlers[method]({
        req: { id: "req-engram" } as never,
        params: {
          key: engramSessionKey,
          message: "ordinary external follow-up",
          idempotencyKey: "run-external",
        },
        respond: respondMock as unknown as RespondFn,
        context,
        client: null,
        isWebchatConnect: () => false,
      });

      expect(respondMock).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ message: "engram_coordinator_admission_required" }),
      );
      expect(chatSendMock).not.toHaveBeenCalled();
      expect(abortMock).not.toHaveBeenCalled();
    },
  );

  it.each(["sessions.send", "sessions.steer"] as const)(
    "rejects %s for a stale agent before sending or interrupting",
    async (method) => {
      const staleKey = "agent:ghost:subagent:stale";
      loadSessionEntryMock.mockReturnValue({
        cfg: { agents: { list: [{ id: "main", default: true }] } },
        canonicalKey: staleKey,
        storePath: "/tmp/sessions.json",
        entry: { sessionId: "sess-ghost" },
      });

      const abortMock = vi.fn();
      const respondMock = vi.fn();
      const context = {
        chatAbortControllers: new Map([
          ["run-ghost", { abort: abortMock, sessionId: "sess-ghost" }],
        ]),
      } as unknown as GatewayRequestContext;

      await sessionsHandlers[method]({
        req: { id: "req-ghost" } as never,
        params: {
          key: staleKey,
          message: "do not dispatch",
          idempotencyKey: "run-new",
        },
        respond: respondMock as unknown as RespondFn,
        context,
        client: null,
        isWebchatConnect: () => false,
      });

      expect(respondMock).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          message: `sessions.${method.slice(9)} unknown agent id "ghost"`,
        }),
      );
      expect(chatSendMock).not.toHaveBeenCalled();
      expect(abortMock).not.toHaveBeenCalled();
    },
  );
});
