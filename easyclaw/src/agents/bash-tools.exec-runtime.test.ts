import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildExecExitOutcome,
  emitExecSystemEvent,
  formatExecFailureReason,
} from "./bash-tools.exec-runtime.js";
const deliverSystemSessionInputMock = vi.fn(async (_params: unknown) => ({
  deliveryId: "delivery-1",
  status: "queued" as const,
}));

describe("emitExecSystemEvent", () => {
  beforeEach(() => {
    deliverSystemSessionInputMock.mockClear();
  });

  it("delivers a typed turn to the event session", () => {
    emitExecSystemEvent("Exec finished", {
      sessionKey: "agent:ops:main",
      contextKey: "exec:run-1",
      deliver: deliverSystemSessionInputMock,
    });

    expect(deliverSystemSessionInputMock).toHaveBeenCalledWith({
      sessionKey: "agent:ops:main",
      idempotencyKey: expect.stringMatching(/^exec-event:exec:run-1:/),
      input: expect.objectContaining({
        kind: "system",
        type: "exec-event",
        text: "Exec finished",
      }),
    });
  });

  it("preserves a global target when global sessions are configured", () => {
    emitExecSystemEvent("Exec finished", {
      sessionKey: "global",
      contextKey: "exec:run-global",
      deliver: deliverSystemSessionInputMock,
    });

    expect(deliverSystemSessionInputMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "global",
      }),
    );
  });

  it("ignores events without a session key", () => {
    emitExecSystemEvent("Exec finished", {
      sessionKey: "  ",
      contextKey: "exec:run-2",
      deliver: deliverSystemSessionInputMock,
    });

    expect(deliverSystemSessionInputMock).not.toHaveBeenCalled();
  });
});

describe("formatExecFailureReason", () => {
  it("formats timeout guidance with the configured timeout", () => {
    expect(
      formatExecFailureReason({
        failureKind: "overall-timeout",
        exitSignal: "SIGKILL",
        timeoutSec: 45,
      }),
    ).toContain("45 seconds");
  });

  it("formats shell failures without timeout-specific guidance", () => {
    expect(
      formatExecFailureReason({
        failureKind: "shell-command-not-found",
        exitSignal: null,
        timeoutSec: 45,
      }),
    ).toBe("Command not found");
  });

  it("explains a memory fuse trip and tells the agent not to repeat it", () => {
    expect(
      formatExecFailureReason({
        failureKind: "memory-limit",
        exitSignal: "SIGKILL",
        timeoutSec: null,
        memoryLimitBytes: 1536 * 1024 ** 2,
        peakRssBytes: 1600 * 1024 ** 2,
      }),
    ).toBe(
      "Command stopped to protect Easy from running out of memory after its process tree reached 1600 MiB (limit 1536 MiB). Do not immediately repeat the same command; reduce its concurrency or split the work.",
    );
  });
});

describe("buildExecExitOutcome", () => {
  it("keeps non-zero normal exits in the completed path", () => {
    expect(
      buildExecExitOutcome({
        exit: {
          reason: "exit",
          exitCode: 1,
          exitSignal: null,
          durationMs: 123,
          stdout: "",
          stderr: "",
          timedOut: false,
          noOutputTimedOut: false,
        },
        aggregated: "done",
        durationMs: 123,
        timeoutSec: 30,
      }),
    ).toMatchObject({
      status: "completed",
      exitCode: 1,
      aggregated: "done\n\n(Command exited with code 1)",
    });
  });

  it("classifies timed out exits as failures with a reason", () => {
    expect(
      buildExecExitOutcome({
        exit: {
          reason: "overall-timeout",
          exitCode: null,
          exitSignal: "SIGKILL",
          durationMs: 123,
          stdout: "",
          stderr: "",
          timedOut: true,
          noOutputTimedOut: false,
        },
        aggregated: "",
        durationMs: 123,
        timeoutSec: 30,
      }),
    ).toMatchObject({
      status: "failed",
      failureKind: "overall-timeout",
      timedOut: true,
      reason: expect.stringContaining("30 seconds"),
    });
  });

  it("classifies memory-limited exits as failures", () => {
    expect(
      buildExecExitOutcome({
        exit: {
          reason: "memory-limit",
          exitCode: null,
          exitSignal: "SIGKILL",
          durationMs: 123,
          stdout: "",
          stderr: "",
          timedOut: false,
          noOutputTimedOut: false,
          memoryLimitBytes: 1536 * 1024 ** 2,
          peakRssBytes: 1600 * 1024 ** 2,
        },
        aggregated: "",
        durationMs: 123,
        timeoutSec: null,
      }),
    ).toMatchObject({
      status: "failed",
      failureKind: "memory-limit",
      timedOut: false,
      reason: expect.stringContaining("Do not immediately repeat"),
    });
  });
});
