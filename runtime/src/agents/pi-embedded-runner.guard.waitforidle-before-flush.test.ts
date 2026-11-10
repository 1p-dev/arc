import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AbortReason, makeAbortReason } from "./abort-reason.js";
import {
  flushPendingToolResultsAfterIdle,
  resolveTeardownIdleWaitMs,
} from "./pi-embedded-runner/wait-for-idle-before-flush.js";
import { guardSessionManager } from "./session-tool-result-guard-wrapper.js";

function assistantToolCall(id: string): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id, name: "exec", arguments: {} }],
    stopReason: "toolUse",
  } as AgentMessage;
}

function toolResult(id: string, text: string): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    content: [{ type: "text", text }],
    isError: false,
  } as AgentMessage;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function getMessages(sm: ReturnType<typeof guardSessionManager>): AgentMessage[] {
  return sm
    .getEntries()
    .filter((e) => e.type === "message")
    .map((e) => (e as { message: AgentMessage }).message);
}

describe("flushPendingToolResultsAfterIdle", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for idle so real tool results can land before flush", async () => {
    const sm = guardSessionManager(SessionManager.inMemory());
    const appendMessage = sm.appendMessage.bind(sm) as unknown as (message: AgentMessage) => void;
    const idle = deferred<void>();
    const agent = { waitForIdle: () => idle.promise };

    appendMessage(assistantToolCall("call_retry_1"));
    const flushPromise = flushPendingToolResultsAfterIdle({
      agent,
      sessionManager: sm,
      timeoutMs: 1_000,
    });

    // Flush is waiting for idle; synthetic result must not appear yet.
    await Promise.resolve();
    expect(getMessages(sm).map((m) => m.role)).toEqual(["assistant"]);

    // Tool completes before idle wait finishes.
    appendMessage(toolResult("call_retry_1", "command output here"));
    idle.resolve();
    await flushPromise;

    const messages = getMessages(sm);
    expect(messages.map((m) => m.role)).toEqual(["assistant", "toolResult"]);
    expect((messages[1] as { isError?: boolean }).isError).not.toBe(true);
    expect((messages[1] as { content?: Array<{ text?: string }> }).content?.[0]?.text).toBe("command output here");
  });

  it("flushes pending tool call after timeout when idle never resolves", async () => {
    const sm = guardSessionManager(SessionManager.inMemory());
    const appendMessage = sm.appendMessage.bind(sm) as unknown as (message: AgentMessage) => void;
    vi.useFakeTimers();
    const agent = { waitForIdle: () => new Promise<void>(() => {}) };

    appendMessage(assistantToolCall("call_orphan_1"));

    const flushPromise = flushPendingToolResultsAfterIdle({
      agent,
      sessionManager: sm,
      timeoutMs: 30,
    });
    await vi.advanceTimersByTimeAsync(30);
    await flushPromise;

    const entries = getMessages(sm);

    expect(entries.length).toBe(2);
    expect(entries[1].role).toBe("toolResult");
    expect((entries[1] as { isError?: boolean }).isError).toBe(true);
    expect((entries[1] as { content?: Array<{ text?: string }> }).content?.[0]?.text).toContain("missing tool result");
  });

  it("clears pending without synthetic flush when timeout cleanup is requested", async () => {
    const sm = guardSessionManager(SessionManager.inMemory());
    const appendMessage = sm.appendMessage.bind(sm) as unknown as (message: AgentMessage) => void;
    vi.useFakeTimers();
    const agent = { waitForIdle: () => new Promise<void>(() => {}) };

    appendMessage(assistantToolCall("call_orphan_2"));

    const flushPromise = flushPendingToolResultsAfterIdle({
      agent,
      sessionManager: sm,
      timeoutMs: 30,
      clearPendingOnTimeout: true,
    });
    await vi.advanceTimersByTimeAsync(30);
    await flushPromise;

    expect(getMessages(sm).map((m) => m.role)).toEqual(["assistant"]);

    appendMessage({
      role: "user",
      content: "still there?",
      timestamp: Date.now(),
    } as AgentMessage);
    expect(getMessages(sm).map((m) => m.role)).toEqual(["assistant", "user"]);
  });

  it("clears timeout handle when waitForIdle resolves first", async () => {
    const sm = guardSessionManager(SessionManager.inMemory());
    vi.useFakeTimers();
    const agent = {
      waitForIdle: async () => {},
    };

    await flushPendingToolResultsAfterIdle({
      agent,
      sessionManager: sm,
      timeoutMs: 30_000,
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});

// A stopped run's teardown waited the full 30 s for a `process` poll that
// ignored the stop, and held its session's lane all that time (arc live test
// on mai, 2026-11-10). Only a manager's stop is cut short: the operator's Stop
// keeps the full wait, because a tool that ignores it may still land its work
// and the next turn must not see that call as unanswered (arc lane E review).
describe("how long a run's teardown waits for a tool still running", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The facts the attempt hands over: how its run ended, and its own signal's reason. */
  const run = (reason: AbortReason | undefined, ended: { aborted?: boolean; timedOut?: boolean } = {}) => ({
    aborted: ended.aborted ?? reason !== undefined,
    timedOut: ended.timedOut ?? false,
    abortSignalReason: reason ? makeAbortReason(reason) : undefined,
  });

  it("a run its manager stopped waits only the settle bound, then clears the call a tool never answered", async () => {
    const waitMs = resolveTeardownIdleWaitMs({ yieldDetected: false, run: run("manager_stop") });
    expect(waitMs).toBeGreaterThan(0);
    expect(waitMs).toBeLessThanOrEqual(2_000);

    const sm = guardSessionManager(SessionManager.inMemory());
    const appendMessage = sm.appendMessage.bind(sm) as unknown as (message: AgentMessage) => void;
    vi.useFakeTimers();
    const agent = { waitForIdle: () => new Promise<void>(() => {}) };
    appendMessage(assistantToolCall("call_ignores_stop"));

    let released = false;
    const flushPromise = flushPendingToolResultsAfterIdle({
      agent,
      sessionManager: sm,
      timeoutMs: waitMs,
      clearPendingOnTimeout: true,
    }).then(() => {
      released = true;
    });
    await vi.advanceTimersByTimeAsync(waitMs ?? 0);
    await flushPromise;

    expect(released).toBe(true);
    expect(getMessages(sm).map((m) => m.role)).toEqual(["assistant"]);
  });

  // Undefined is the full bound, DEFAULT_WAIT_FOR_IDLE_TIMEOUT_MS.
  it.each([
    ["the operator's Stop", "user_stop"],
    ["a stop command", "stop_command"],
    ["a newer message", "superseded"],
    ["a dropped connection", "connection_lost"],
    ["the low-disk safeguard", "disk_safeguard"],
    ["an unattributed stop, a shutdown among them", "unknown"],
  ] as const)("a run stopped by %s keeps the full idle bound", (_who, reason) => {
    expect(resolveTeardownIdleWaitMs({ yieldDetected: false, run: run(reason) })).toBeUndefined();
  });

  it("a manager's reason on a run that timed out, or was not aborted, keeps the full idle bound", () => {
    expect(
      resolveTeardownIdleWaitMs({ yieldDetected: false, run: run("manager_stop", { timedOut: true }) }),
    ).toBeUndefined();
    expect(
      resolveTeardownIdleWaitMs({ yieldDetected: false, run: run("manager_stop", { aborted: false }) }),
    ).toBeUndefined();
  });

  it("a run that ended on its own keeps the full idle bound", () => {
    expect(resolveTeardownIdleWaitMs({ yieldDetected: false, run: run(undefined) })).toBeUndefined();
    expect(resolveTeardownIdleWaitMs({ yieldDetected: false })).toBeUndefined();
  });

  it("a yield keeps the settle budget it was given", () => {
    expect(resolveTeardownIdleWaitMs({ yieldDetected: true, yieldSettleTimeoutMs: 700 })).toBe(700);
  });
});
