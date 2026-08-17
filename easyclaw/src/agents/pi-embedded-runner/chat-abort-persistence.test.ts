import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  __testing,
  persistPendingChatAbortToSessionManager,
  queuePendingChatAbortPersistence,
} from "./chat-abort-persistence.js";

type TestEntry = {
  type: "message";
  id: string;
  message: Record<string, unknown>;
};

function createSessionManagerHarness() {
  const entries: TestEntry[] = [];
  const appendMessage = vi.fn((message: Record<string, unknown>) => {
    const id = `message-${entries.length + 1}`;
    entries.push({ type: "message", id, message });
    return id;
  });
  return {
    entries,
    appendMessage,
    sessionManager: {
      appendMessage,
    } as unknown as Pick<SessionManager, "appendMessage">,
  };
}

describe("chat abort persistence", () => {
  beforeEach(() => {
    __testing.reset();
  });

  it("persists a partial and notice through the caller-owned session manager", () => {
    const harness = createSessionManagerHarness();
    queuePendingChatAbortPersistence({
      runId: "run-1",
      sessionId: "session-1",
      sessionKey: "agent:main:main",
      partialText: "Partial reply",
      abortOrigin: "rpc",
      abortReason: "user_stop",
    });

    expect(
      persistPendingChatAbortToSessionManager({
        runId: "run-1",
        sessionId: "session-1",
        sessionFile: "/tmp/session-1.jsonl",
        sessionManager: harness.sessionManager,
      }),
    ).toBe(true);

    expect(harness.entries).toHaveLength(2);
    expect(harness.entries[0]?.message).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Partial reply" }],
      idempotencyKey: "run-1:assistant",
      openclawAbort: {
        aborted: true,
        origin: "rpc",
        runId: "run-1",
      },
    });
    expect(harness.entries[1]?.message).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "[Response interrupted by user]" }],
      idempotencyKey: "run-1:abort-notice",
      openclawSystem: {
        type: "abort",
        data: { reason: "user_stop" },
      },
    });
    expect(__testing.peek("run-1")).toBeUndefined();
  });

  it("uses in-memory idempotency when a run is registered twice", () => {
    const harness = createSessionManagerHarness();
    const pending = {
      runId: "run-repeat",
      sessionId: "session-repeat",
      sessionKey: "agent:main:main",
      partialText: "Partial reply",
      abortOrigin: "rpc" as const,
      abortReason: "user_stop" as const,
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      queuePendingChatAbortPersistence(pending);
      expect(
        persistPendingChatAbortToSessionManager({
          runId: pending.runId,
          sessionId: pending.sessionId,
          sessionFile: "/tmp/session-repeat.jsonl",
          sessionManager: harness.sessionManager,
        }),
      ).toBe(true);
    }

    expect(harness.entries).toHaveLength(2);
    expect(harness.appendMessage).toHaveBeenCalledTimes(2);
  });

  it("writes the notice without fabricating a blank partial", () => {
    const harness = createSessionManagerHarness();
    queuePendingChatAbortPersistence({
      runId: "run-stop",
      sessionId: "session-stop",
      sessionKey: "agent:main:main",
      partialText: " \n ",
      abortOrigin: "stop-command",
      abortReason: "stop_command",
    });

    expect(
      persistPendingChatAbortToSessionManager({
        runId: "run-stop",
        sessionId: "session-stop",
        sessionFile: "/tmp/session-stop.jsonl",
        sessionManager: harness.sessionManager,
      }),
    ).toBe(true);

    expect(harness.entries).toHaveLength(1);
    expect(harness.entries[0]?.message).toMatchObject({
      content: [{ type: "text", text: "[Response interrupted: Stopped by command.]" }],
      idempotencyKey: "run-stop:abort-notice",
    });
  });
});
