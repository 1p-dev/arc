import { afterEach, describe, expect, it, vi } from "vitest";
import { noteRunQueued, resetQueuedRunsForTest } from "../agents/pi-embedded-runner/queued-runs.js";
import {
  abortChatRunById,
  abortChatRunsForSessionKey,
  isChatStopCommandText,
  type ChatAbortOps,
  type ChatAbortControllerEntry,
} from "./chat-abort.js";

afterEach(() => {
  resetQueuedRunsForTest();
});

function createActiveEntry(sessionKey: string): ChatAbortControllerEntry {
  const now = Date.now();
  return {
    controller: new AbortController(),
    sessionId: "sess-1",
    sessionKey,
    startedAtMs: now,
    expiresAtMs: now + 10_000,
  };
}

function createOps(params: { runId: string; entry: ChatAbortControllerEntry; buffer?: string }): ChatAbortOps & {
  broadcast: ReturnType<typeof vi.fn>;
  nodeSendToSession: ReturnType<typeof vi.fn>;
  removeChatRun: ReturnType<typeof vi.fn>;
} {
  const { runId, entry, buffer } = params;
  const broadcast = vi.fn();
  const nodeSendToSession = vi.fn();
  const removeChatRun = vi.fn();

  return {
    chatAbortControllers: new Map([[runId, entry]]),
    chatRunBuffers: new Map(buffer !== undefined ? [[runId, buffer]] : []),
    chatDeltaSentAt: new Map([[runId, Date.now()]]),
    chatDeltaLastBroadcastLen: new Map([[runId, buffer?.length ?? 0]]),
    chatAbortedRuns: new Map(),
    removeChatRun,
    agentRunSeq: new Map(),
    broadcast,
    nodeSendToSession,
  };
}

describe("isChatStopCommandText", () => {
  it("matches slash and standalone multilingual stop forms", () => {
    expect(isChatStopCommandText(" /STOP!!! ")).toBe(true);
    expect(isChatStopCommandText("stop please")).toBe(true);
    expect(isChatStopCommandText("do not do that")).toBe(true);
    expect(isChatStopCommandText("停止")).toBe(true);
    expect(isChatStopCommandText("やめて")).toBe(true);
    expect(isChatStopCommandText("توقف")).toBe(true);
    expect(isChatStopCommandText("остановись")).toBe(true);
    expect(isChatStopCommandText("halt")).toBe(true);
    expect(isChatStopCommandText("stopp")).toBe(true);
    expect(isChatStopCommandText("pare")).toBe(true);
    expect(isChatStopCommandText("/status")).toBe(false);
    expect(isChatStopCommandText("please do not do that")).toBe(false);
    expect(isChatStopCommandText("keep going")).toBe(false);
  });
});

describe("abortChatRunById", () => {
  it("broadcasts aborted payload with partial message when buffered text exists", () => {
    const runId = "run-1";
    const sessionKey = "main";
    const entry = createActiveEntry(sessionKey);
    const ops = createOps({ runId, entry, buffer: "  Partial reply  " });
    ops.agentRunSeq.set(runId, 2);
    ops.agentRunSeq.set("client-run-1", 4);
    ops.removeChatRun.mockReturnValue({ sessionKey, clientRunId: "client-run-1" });

    const result = abortChatRunById(ops, { runId, sessionKey, stopReason: "user" });

    expect(result).toEqual({ aborted: true });
    expect(entry.controller.signal.aborted).toBe(true);
    expect(ops.chatAbortControllers.has(runId)).toBe(false);
    expect(ops.chatRunBuffers.has(runId)).toBe(false);
    expect(ops.chatDeltaSentAt.has(runId)).toBe(false);
    expect(ops.chatDeltaLastBroadcastLen.has(runId)).toBe(false);
    expect(ops.removeChatRun).toHaveBeenCalledWith(runId, runId, sessionKey);
    expect(ops.agentRunSeq.has(runId)).toBe(false);
    expect(ops.agentRunSeq.has("client-run-1")).toBe(false);

    expect(ops.broadcast).toHaveBeenCalledTimes(1);
    const payload = ops.broadcast.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload).toEqual(
      expect.objectContaining({
        runId,
        sessionKey,
        seq: 3,
        state: "aborted",
        stopReason: "user",
      }),
    );
    expect(payload.message).toEqual(
      expect.objectContaining({
        role: "assistant",
        content: [{ type: "text", text: "  Partial reply  " }],
      }),
    );
    expect((payload.message as { timestamp?: unknown }).timestamp).toEqual(expect.any(Number));
    expect(ops.nodeSendToSession).toHaveBeenCalledWith(sessionKey, "chat", payload);
  });

  it("omits aborted message when buffered text is empty", () => {
    const runId = "run-1";
    const sessionKey = "main";
    const entry = createActiveEntry(sessionKey);
    const ops = createOps({ runId, entry, buffer: "   " });

    const result = abortChatRunById(ops, { runId, sessionKey });

    expect(result).toEqual({ aborted: true });
    const payload = ops.broadcast.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload.message).toBeUndefined();
  });

  it("preserves partial message even when abort listeners clear buffers synchronously", () => {
    const runId = "run-1";
    const sessionKey = "main";
    const entry = createActiveEntry(sessionKey);
    const ops = createOps({ runId, entry, buffer: "streamed text" });

    // Simulate synchronous cleanup triggered by AbortController listeners.
    entry.controller.signal.addEventListener("abort", () => {
      ops.chatRunBuffers.delete(runId);
    });

    const result = abortChatRunById(ops, { runId, sessionKey });

    expect(result).toEqual({ aborted: true });
    const payload = ops.broadcast.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload.message).toEqual(
      expect.objectContaining({
        role: "assistant",
        content: [{ type: "text", text: "streamed text" }],
      }),
    );
  });
});

describe("abortChatRunsForSessionKey", () => {
  it("skips lane-queued runs when skipQueuedRuns is set", () => {
    const sessionKey = "agent:main:subagent:worker";
    const active = createActiveEntry(sessionKey);
    const queued = createActiveEntry(sessionKey);
    const ops = createOps({ runId: "run-active", entry: active });
    ops.chatAbortControllers.set("run-queued", queued);
    noteRunQueued({
      runId: "run-queued",
      sessionKey,
      lane: `session:${sessionKey}`,
      info: {
        queuedAhead: 0,
        activeCount: 1,
        current: () => ({ queuedAhead: 0, activeCount: 1 }),
      },
      stopSignal: queued.controller.signal,
    });

    const result = abortChatRunsForSessionKey(ops, {
      sessionKey,
      stopReason: "restarted by steer",
      abortReason: "superseded",
      skipQueuedRuns: true,
    });

    expect(result).toEqual({ aborted: true, runIds: ["run-active"] });
    expect(active.controller.signal.aborted).toBe(true);
    expect(ops.chatAbortedRuns.has("run-active")).toBe(true);
    expect(queued.controller.signal.aborted).toBe(false);
    expect(ops.chatAbortedRuns.has("run-queued")).toBe(false);
    expect(ops.chatAbortControllers.has("run-queued")).toBe(true);
    expect(ops.broadcast).toHaveBeenCalledTimes(1);
  });

  it("aborts runs that left the session lane or wait on another lane when skipQueuedRuns is set", () => {
    const sessionKey = "agent:main:subagent:worker";
    const leftLane = createActiveEntry(sessionKey);
    const onGlobalLane = createActiveEntry(sessionKey);
    const ops = createOps({ runId: "run-left-lane", entry: leftLane });
    ops.chatAbortControllers.set("run-global-lane", onGlobalLane);
    noteRunQueued({
      runId: "run-left-lane",
      sessionKey,
      lane: `session:${sessionKey}`,
      info: {
        queuedAhead: 0,
        activeCount: 1,
        current: () => undefined,
      },
      stopSignal: leftLane.controller.signal,
    });
    noteRunQueued({
      runId: "run-global-lane",
      sessionKey,
      lane: "subagent",
      info: {
        queuedAhead: 1,
        activeCount: 4,
        current: () => ({ queuedAhead: 1, activeCount: 4 }),
      },
      stopSignal: onGlobalLane.controller.signal,
    });

    const result = abortChatRunsForSessionKey(ops, {
      sessionKey,
      stopReason: "restarted by steer",
      abortReason: "superseded",
      skipQueuedRuns: true,
    });

    expect(result).toEqual({ aborted: true, runIds: ["run-left-lane", "run-global-lane"] });
    expect(leftLane.controller.signal.aborted).toBe(true);
    expect(onGlobalLane.controller.signal.aborted).toBe(true);
    expect(ops.chatAbortedRuns.has("run-left-lane")).toBe(true);
    expect(ops.chatAbortedRuns.has("run-global-lane")).toBe(true);
  });

  it("aborts lane-queued runs by default", () => {
    const sessionKey = "agent:main:subagent:worker";
    const active = createActiveEntry(sessionKey);
    const queued = createActiveEntry(sessionKey);
    const ops = createOps({ runId: "run-active", entry: active });
    ops.chatAbortControllers.set("run-queued", queued);
    noteRunQueued({
      runId: "run-queued",
      sessionKey,
      lane: `session:${sessionKey}`,
      info: {
        queuedAhead: 0,
        activeCount: 1,
        current: () => ({ queuedAhead: 0, activeCount: 1 }),
      },
      stopSignal: queued.controller.signal,
    });

    const result = abortChatRunsForSessionKey(ops, {
      sessionKey,
      stopReason: "stopped by its manager",
      abortReason: "manager_stop",
    });

    expect(result).toEqual({ aborted: true, runIds: ["run-active", "run-queued"] });
    expect(active.controller.signal.aborted).toBe(true);
    expect(queued.controller.signal.aborted).toBe(true);
    expect(ops.chatAbortedRuns.has("run-active")).toBe(true);
    expect(ops.chatAbortedRuns.has("run-queued")).toBe(true);
  });
});
