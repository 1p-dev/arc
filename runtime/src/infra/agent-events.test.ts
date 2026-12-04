import { describe, expect, test } from "vitest";
import {
  attachChatUiConnToSessionRuns,
  clearAgentRunContext,
  createAgentRunLifecycleOwner,
  deferAgentTerminalError,
  emitAgentEvent,
  getAgentRunContext,
  onAgentEvent,
  registerAgentRunContext,
  resetAgentEventsForTest,
  resetAgentRunContextForTest,
} from "./agent-events.js";

type AgentEventsModule = typeof import("./agent-events.js");

const agentEventsModuleUrl = new URL("./agent-events.ts", import.meta.url).href;

async function importAgentEventsModule(cacheBust: string): Promise<AgentEventsModule> {
  return (await import(`${agentEventsModuleUrl}?t=${cacheBust}`)) as AgentEventsModule;
}

describe("agent-events sequencing", () => {
  test("stores and clears run context", async () => {
    resetAgentRunContextForTest();
    registerAgentRunContext("run-1", { sessionKey: "main" });
    expect(getAgentRunContext("run-1")?.sessionKey).toBe("main");
    clearAgentRunContext("run-1");
    expect(getAgentRunContext("run-1")).toBeUndefined();
  });

  test("preserves initiatorConnId across run context merges and updates active session runs on steer", () => {
    resetAgentRunContextForTest();
    registerAgentRunContext("run-ui-1", {
      sessionKey: "agent:main:aa:chat-1",
      initiatorConnId: "conn-1",
    });
    registerAgentRunContext("run-ui-1", {
      sessionKey: "agent:main:aa:chat-1",
      isControlUiVisible: true,
    });
    expect(getAgentRunContext("run-ui-1")?.initiatorConnId).toBe("conn-1");

    registerAgentRunContext("run-other", { sessionKey: "agent:main:aa:chat-2" });
    attachChatUiConnToSessionRuns("agent:main:AA:CHAT-1", "conn-2");
    expect(getAgentRunContext("run-ui-1")?.initiatorConnId).toBe("conn-2");
    expect(getAgentRunContext("run-other")?.initiatorConnId).toBeUndefined();
  });

  test("maintains monotonic seq per runId", async () => {
    const seen: Record<string, number[]> = {};
    const stop = onAgentEvent((evt) => {
      const list = seen[evt.runId] ?? [];
      seen[evt.runId] = list;
      list.push(evt.seq);
    });

    emitAgentEvent({ runId: "run-1", stream: "lifecycle", data: {} });
    emitAgentEvent({ runId: "run-1", stream: "lifecycle", data: {} });
    emitAgentEvent({ runId: "run-2", stream: "lifecycle", data: {} });
    emitAgentEvent({ runId: "run-1", stream: "lifecycle", data: {} });

    stop();

    expect(seen["run-1"]).toEqual([1, 2, 3]);
    expect(seen["run-2"]).toEqual([1]);
  });

  test("preserves compaction ordering on the event bus", async () => {
    const phases: Array<string> = [];
    const stop = onAgentEvent((evt) => {
      if (evt.runId !== "run-1") {
        return;
      }
      if (evt.stream !== "compaction") {
        return;
      }
      if (typeof evt.data?.phase === "string") {
        phases.push(evt.data.phase);
      }
    });

    emitAgentEvent({ runId: "run-1", stream: "compaction", data: { phase: "start" } });
    emitAgentEvent({
      runId: "run-1",
      stream: "compaction",
      data: { phase: "end", willRetry: false },
    });

    stop();

    expect(phases).toEqual(["start", "end"]);
  });

  test("omits sessionKey for runs hidden from Control UI", async () => {
    resetAgentRunContextForTest();
    registerAgentRunContext("run-hidden", {
      sessionKey: "session-imessage",
      isControlUiVisible: false,
    });

    let receivedSessionKey: string | undefined;
    const stop = onAgentEvent((evt) => {
      receivedSessionKey = evt.sessionKey;
    });
    emitAgentEvent({
      runId: "run-hidden",
      stream: "assistant",
      data: { text: "hi" },
      sessionKey: "session-imessage",
    });
    stop();

    expect(receivedSessionKey).toBeUndefined();
  });

  test("merges later run context updates into existing runs", async () => {
    resetAgentRunContextForTest();
    registerAgentRunContext("run-ctx", {
      sessionKey: "session-main",
      isControlUiVisible: true,
    });
    registerAgentRunContext("run-ctx", {
      verboseLevel: "full",
      isSentry: true,
      teamChat: {
        record: {
          threadId: "thread-1",
          fromAgentId: "main",
          fromSessionKey: "session-main",
          toAgentId: "researcher",
          toSessionKey: "session-researcher",
          deliveryMode: "wake",
          direction: "incoming",
        },
        captureReply: true,
        replyRoute: { deliver: false, channel: "webchat" },
      },
    });

    expect(getAgentRunContext("run-ctx")).toEqual({
      sessionKey: "session-main",
      verboseLevel: "full",
      isSentry: true,
      teamChat: {
        record: {
          threadId: "thread-1",
          fromAgentId: "main",
          fromSessionKey: "session-main",
          toAgentId: "researcher",
          toSessionKey: "session-researcher",
          deliveryMode: "wake",
          direction: "incoming",
        },
        captureReply: true,
        replyRoute: { deliver: false, channel: "webchat" },
      },
      isControlUiVisible: true,
    });
  });

  test("falls back to registered sessionKey when event sessionKey is blank", async () => {
    resetAgentRunContextForTest();
    registerAgentRunContext("run-ctx", { sessionKey: "session-main" });

    let receivedSessionKey: string | undefined;
    const stop = onAgentEvent((evt) => {
      receivedSessionKey = evt.sessionKey;
    });
    emitAgentEvent({
      runId: "run-ctx",
      stream: "assistant",
      data: { text: "hi" },
      sessionKey: "   ",
    });
    stop();

    expect(receivedSessionKey).toBe("session-main");
  });

  test("keeps notifying later listeners when one throws", async () => {
    const seen: string[] = [];
    const stopBad = onAgentEvent(() => {
      throw new Error("boom");
    });
    const stopGood = onAgentEvent((evt) => {
      seen.push(evt.runId);
    });

    expect(() =>
      emitAgentEvent({
        runId: "run-safe",
        stream: "assistant",
        data: { text: "hi" },
      }),
    ).not.toThrow();

    stopGood();
    stopBad();

    expect(seen).toEqual(["run-safe"]);
  });

  test("defers only terminal errors and flushes the latest one once", () => {
    resetAgentEventsForTest();
    const seen: Array<{ phase?: unknown; error?: unknown; seq: number }> = [];
    const stop = onAgentEvent((event) => {
      if (event.runId === "run-deferred") {
        seen.push({ phase: event.data.phase, error: event.data.error, seq: event.seq });
      }
    });
    const deferred = deferAgentTerminalError("run-deferred");

    emitAgentEvent({
      runId: "run-deferred",
      stream: "lifecycle",
      data: { phase: "attempt_error", error: "candidate one" },
    });
    emitAgentEvent({
      runId: "run-deferred",
      stream: "lifecycle",
      data: { phase: "error", error: "first summary" },
    });
    emitAgentEvent({
      runId: "run-deferred",
      stream: "assistant",
      data: { text: "still running" },
    });
    emitAgentEvent({
      runId: "run-deferred",
      stream: "lifecycle",
      data: { phase: "error", error: "final summary" },
    });

    expect(seen).toEqual([
      { phase: "attempt_error", error: "candidate one", seq: 1 },
      { phase: undefined, error: undefined, seq: 2 },
    ]);
    expect(deferred.hasPending()).toBe(true);
    expect(deferred.flush()).toBe(true);
    expect(deferred.flush()).toBe(false);
    expect(seen.at(-1)).toEqual({ phase: "error", error: "final summary", seq: 3 });
    stop();
    resetAgentEventsForTest();
  });

  test("drops a deferred terminal error when recovery succeeds", () => {
    resetAgentEventsForTest();
    const phases: unknown[] = [];
    const stop = onAgentEvent((event) => {
      if (event.runId === "run-recovered") {
        phases.push(event.data.phase);
      }
    });
    const deferred = deferAgentTerminalError("run-recovered");
    emitAgentEvent({
      runId: "run-recovered",
      stream: "lifecycle",
      data: { phase: "error", error: "transient" },
    });

    deferred.cancel();
    expect(deferred.hasPending()).toBe(false);
    expect(deferred.flush()).toBe(false);
    expect(phases).toEqual([]);

    emitAgentEvent({
      runId: "run-recovered",
      stream: "lifecycle",
      data: { phase: "end" },
    });
    expect(phases).toEqual(["end"]);
    stop();
    resetAgentEventsForTest();
  });

  test("lets a direct run owner close missing terminal lifecycle exactly once", () => {
    resetAgentEventsForTest();
    const phases: unknown[] = [];
    const stop = onAgentEvent((event) => {
      if (event.runId === "run-direct") {
        phases.push(event.data.phase);
      }
    });
    const owner = createAgentRunLifecycleOwner({ runId: "run-direct" });

    owner.observe({ stream: "lifecycle", data: { phase: "attempt_error" } });
    expect(owner.error("failed")).toBe(true);
    expect(owner.end()).toBe(false);

    const completedOwner = createAgentRunLifecycleOwner({ runId: "run-completed" });
    completedOwner.observe({ stream: "lifecycle", data: { phase: "end" } });
    expect(completedOwner.error("late failure")).toBe(false);

    expect(phases).toEqual(["error"]);
    stop();
    resetAgentEventsForTest();
  });

  test("shares run context, listeners, and sequence state across duplicate module instances", async () => {
    const first = await importAgentEventsModule(`first-${Date.now()}`);
    const second = await importAgentEventsModule(`second-${Date.now()}`);

    first.resetAgentEventsForTest();
    first.registerAgentRunContext("run-dup", { sessionKey: "session-dup" });

    const seen: Array<{ seq: number; sessionKey?: string }> = [];
    const stop = first.onAgentEvent((evt) => {
      if (evt.runId === "run-dup") {
        seen.push({ seq: evt.seq, sessionKey: evt.sessionKey });
      }
    });

    second.emitAgentEvent({
      runId: "run-dup",
      stream: "assistant",
      data: { text: "from second" },
      sessionKey: "   ",
    });
    first.emitAgentEvent({
      runId: "run-dup",
      stream: "assistant",
      data: { text: "from first" },
      sessionKey: "   ",
    });

    stop();

    expect(second.getAgentRunContext("run-dup")).toEqual({ sessionKey: "session-dup" });
    expect(seen).toEqual([
      { seq: 1, sessionKey: "session-dup" },
      { seq: 2, sessionKey: "session-dup" },
    ]);

    first.resetAgentEventsForTest();
  });
});
