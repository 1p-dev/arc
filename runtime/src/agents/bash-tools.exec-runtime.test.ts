import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProcessSession } from "./bash-process-registry.js";
import {
  buildExecExitOutcome,
  emitExecSystemEvent,
  EXEC_COMPLETION_OWN_WORK_NOTE,
  formatExecFailureReason,
  flushExecWakeSummaryForTests,
  registerExecCompletionCallback,
  resetExecWakeBudgetsForTests,
} from "./bash-tools.exec-runtime.js";
import { resolveExecStartingOrigin } from "./bash-tools.exec.js";
import {
  getDurableWake,
  listDurableWakes,
  resetDurableWakeLedgerForTests,
  setDurableWakeLedgerPathForTests,
} from "./durable-wake-ledger.js";
import { runBeforeToolCallHook } from "./pi-tools.before-tool-call.js";
import { systemInputProvenance } from "./session-input/system-input-provenance.js";
import type { SessionSystemInput } from "./session-input/types.js";
import { withSessionPassOnMark } from "./tools/policy/inside-session.js";
import { OUTSIDE_TURN_ERROR_CODE, OUTSIDE_TURN_REFUSAL_MESSAGE } from "./tools/policy/outside-turn-gate.js";
import { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } from "./turn-origin.js";
const deliverSystemSessionInputMock = vi.fn(async (_params: unknown) => ({
  deliveryId: "delivery-1",
  status: "queued" as const,
}));

function createBackgroundSession(overrides: Partial<ProcessSession> = {}): ProcessSession {
  return {
    id: "exec-session-1",
    command: "echo done",
    sessionKey: "agent:ops:main",
    notifyOnExit: true,
    startedAt: 1,
    maxOutputChars: 200_000,
    totalOutputChars: 0,
    pendingStdout: [],
    pendingStderr: [],
    pendingStdoutChars: 0,
    pendingStderrChars: 0,
    aggregated: "",
    tail: "",
    exited: false,
    truncated: false,
    backgrounded: true,
    ...overrides,
  };
}

// The ledger file is process-global and this suite registers real background
// execs, so it gets its own directory rather than the machine's state dir.
let ledgerDir: string;

beforeEach(() => {
  ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), "exec-runtime-wake-"));
  resetDurableWakeLedgerForTests();
  setDurableWakeLedgerPathForTests(path.join(ledgerDir, "wake-ledger.json"));
});

afterEach(() => {
  resetDurableWakeLedgerForTests();
  fs.rmSync(ledgerDir, { recursive: true, force: true });
});

describe("registerExecCompletionCallback", () => {
  beforeEach(() => {
    deliverSystemSessionInputMock.mockClear();
    resetExecWakeBudgetsForTests();
  });

  it("puts the exit on the durable ledger at registration and retires it once the wake lands", async () => {
    const session = createBackgroundSession({ id: "durable-1", command: "sleep 5" });
    let resolveCompletion!: (outcome: {
      status: "completed";
      exitCode: number;
      exitSignal: null;
      durationMs: number;
      aggregated: string;
      timedOut: false;
    }) => void;
    const completion = new Promise<Parameters<typeof resolveCompletion>[0]>((resolve) => {
      resolveCompletion = resolve;
    });

    registerExecCompletionCallback({ session, completion, deliver: deliverSystemSessionInputMock });

    // Before this, the only record that this chat was owed an exit was the
    // closure above, and a restart took it with no trace (#742).
    const record = getDurableWake("exec-completion:durable-1");
    expect(record).toMatchObject({ kind: "exec-exit", sessionKey: "agent:ops:main", attempts: 0, state: "pending" });

    resolveCompletion({
      status: "completed",
      exitCode: 0,
      exitSignal: null,
      durationMs: 5,
      aggregated: "",
      timedOut: false,
    });
    await vi.waitFor(() => expect(deliverSystemSessionInputMock).toHaveBeenCalledOnce());

    await vi.waitFor(() => expect(listDurableWakes()).toHaveLength(0));
  });

  it("registers one interrupt delivery with the terminal result", async () => {
    let resolveCompletion!: (outcome: {
      status: "completed";
      exitCode: number;
      exitSignal: null;
      durationMs: number;
      aggregated: string;
      timedOut: false;
    }) => void;
    const completion = new Promise<Parameters<typeof resolveCompletion>[0]>((resolve) => {
      resolveCompletion = resolve;
    });
    const session = createBackgroundSession();

    expect(
      registerExecCompletionCallback({
        session,
        completion,
        deliver: deliverSystemSessionInputMock,
      }),
    ).toBe(true);
    expect(
      registerExecCompletionCallback({
        session,
        completion,
        deliver: deliverSystemSessionInputMock,
      }),
    ).toBe(false);

    resolveCompletion({
      status: "completed",
      exitCode: 0,
      exitSignal: null,
      durationMs: 25,
      aggregated: "done",
      timedOut: false,
    });
    await vi.waitFor(() => expect(deliverSystemSessionInputMock).toHaveBeenCalledOnce());

    expect(deliverSystemSessionInputMock).toHaveBeenCalledWith({
      sessionKey: "agent:ops:main",
      idempotencyKey: "exec-completion:exec-session-1",
      steerMode: "interrupt",
      input: expect.objectContaining({
        kind: "system",
        type: "exec-event",
        text: expect.stringContaining("done"),
        data: expect.objectContaining({
          event: "completed",
          result: expect.objectContaining({
            status: "completed",
            exitCode: 0,
            output: "done",
          }),
        }),
      }),
    });
  });

  it("names the completion as the agent's own command, so it is not read as an auto-message", async () => {
    const session = createBackgroundSession({ id: "own-work" });
    const completion = Promise.resolve({
      status: "completed" as const,
      exitCode: 0,
      exitSignal: null,
      durationMs: 25,
      aggregated: "3 processes",
      timedOut: false as const,
    });
    registerExecCompletionCallback({ session, completion, deliver: deliverSystemSessionInputMock });
    await vi.waitFor(() => expect(deliverSystemSessionInputMock).toHaveBeenCalledOnce());
    const [call] = deliverSystemSessionInputMock.mock.calls[0] as [{ input: { text: string } }];
    expect(call.input.text).toContain("Exec completed (own-work, code 0) :: 3 processes");
    expect(call.input.text).toContain(EXEC_COMPLETION_OWN_WORK_NOTE);
  });

  it("keeps the full session name in completed and deferred summary notices so process accepts it", async () => {
    const done = {
      status: "completed" as const,
      exitCode: 0,
      exitSignal: null,
      durationMs: 25,
      aggregated: "ok",
      timedOut: false as const,
    };
    registerExecCompletionCallback({
      session: createBackgroundSession({ id: "mild-ridge" }),
      completion: Promise.resolve(done),
      deliver: deliverSystemSessionInputMock,
    });
    await vi.waitFor(() => expect(deliverSystemSessionInputMock).toHaveBeenCalledOnce());
    const [firstCall] = deliverSystemSessionInputMock.mock.calls[0] as [{ input: { text: string } }];
    expect(firstCall.input.text).toContain("Exec completed (mild-ridge, code 0) :: ok");
    expect(firstCall.input.text).not.toContain("mild-rid,");
    expect(getDurableWake("exec-completion:mild-ridge")).toBeUndefined();

    // Fill the hourly wake budget (6 wakes), then verify a deferred 7th completion's summary line keeps its full id.
    for (let i = 0; i < 5; i += 1) {
      registerExecCompletionCallback({
        session: createBackgroundSession({ id: `budget-fill-${i}` }),
        completion: Promise.resolve(done),
        deliver: deliverSystemSessionInputMock,
      });
    }
    await vi.waitFor(() => expect(deliverSystemSessionInputMock).toHaveBeenCalledTimes(6));
    registerExecCompletionCallback({
      session: createBackgroundSession({ id: "sharp-valley" }),
      completion: Promise.resolve(done),
      deliver: deliverSystemSessionInputMock,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await flushExecWakeSummaryForTests("agent:ops:main", deliverSystemSessionInputMock);
    const summaryCall = deliverSystemSessionInputMock.mock.calls.at(-1)?.[0] as { input: { text: string } };
    expect(summaryCall.input.text).toContain("- Exec completed (sharp-valley, code 0)");
    expect(summaryCall.input.text).not.toContain("sharp-va,");
  });

  it('says a timed-out run timed out, with the host\'s reason, never "code 0"', async () => {
    const session = createBackgroundSession({ id: "young-meadow" });
    const completion = Promise.resolve({
      status: "failed" as const,
      exitCode: null,
      exitSignal: null,
      durationMs: 121_000,
      aggregated: "",
      timedOut: true,
      failureKind: "runtime-error" as const,
      reason:
        "the command did not finish in time; the shell session was killed, so the next command starts a fresh one.",
    });

    expect(registerExecCompletionCallback({ session, completion, deliver: deliverSystemSessionInputMock })).toBe(true);
    await vi.waitFor(() => expect(deliverSystemSessionInputMock).toHaveBeenCalledOnce());
    // waitFor above proved the mock was called once, so the first call is there:
    // read it without optional chaining, which the linter reads as a cast that
    // could throw on undefined.
    const firstCall = deliverSystemSessionInputMock.mock.calls[0] as [
      { input: { text: string; data: Record<string, unknown> } },
    ];
    const input = firstCall[0].input;
    expect(input.text).toBe(
      `Exec failed (young-meadow, timed out after 121s: the command did not finish in time; the shell session was killed, so the next command starts a fresh one.)\n${EXEC_COMPLETION_OWN_WORK_NOTE}`,
    );
    expect(input.text).not.toContain("code 0");
    expect(input.data).toMatchObject({ event: "failed", exitCode: null, timedOut: true });
  });

  it("delivers an empty successful result once a callback is registered", async () => {
    const session = createBackgroundSession({ id: "empty-success" });
    const completion = Promise.resolve({
      status: "completed" as const,
      exitCode: 0,
      exitSignal: null,
      durationMs: 10,
      aggregated: "",
      timedOut: false as const,
    });

    expect(
      registerExecCompletionCallback({
        session,
        completion,
        deliver: deliverSystemSessionInputMock,
      }),
    ).toBe(true);
    await vi.waitFor(() => expect(deliverSystemSessionInputMock).toHaveBeenCalledOnce());
    expect(deliverSystemSessionInputMock.mock.calls[0]?.[0]).toMatchObject({
      input: {
        data: {
          result: { status: "completed", output: "" },
        },
      },
    });
  });

  it("carries the starting turn's origin onto the delivered exec-event so operator completions stay inside and outside completions come back outside", async () => {
    const operatorSession = createBackgroundSession({
      id: "exec-op-origin",
      sessionKey: "agent:main:main",
      origin: "operator",
    });
    const outsideSession = createBackgroundSession({
      id: "exec-api-origin",
      sessionKey: "agent:main:main",
      origin: "api",
    });
    const okOutcome = {
      status: "completed" as const,
      exitCode: 0,
      exitSignal: null,
      durationMs: 10,
      aggregated: "done",
      timedOut: false as const,
    };

    expect(
      registerExecCompletionCallback({
        session: operatorSession,
        completion: Promise.resolve(okOutcome),
        deliver: deliverSystemSessionInputMock,
      }),
    ).toBe(true);
    expect(
      registerExecCompletionCallback({
        session: outsideSession,
        completion: Promise.resolve(okOutcome),
        deliver: deliverSystemSessionInputMock,
      }),
    ).toBe(true);

    await vi.waitFor(() => expect(deliverSystemSessionInputMock).toHaveBeenCalledTimes(2));

    const calls = deliverSystemSessionInputMock.mock.calls as Array<[{ input: SessionSystemInput }]>;
    const opInput = calls[0][0].input;
    const apiInput = calls[1][0].input;
    expect(opInput.origin).toBe("operator");
    expect(apiInput.origin).toBe("api");

    const opProv = systemInputProvenance(opInput);
    const apiProv = systemInputProvenance(apiInput);
    expect(opProv.inputProvenance?.origin).toBe("operator");
    expect(apiProv.inputProvenance?.origin).toBe("api");

    const opOrigin = readTurnOrigin({
      sessionKey: "agent:main:main",
      inputProvenance: opProv.inputProvenance,
    });
    const apiOrigin = readTurnOrigin({
      sessionKey: "agent:main:main",
      inputProvenance: apiProv.inputProvenance,
    });
    expect(opOrigin.origin).toBe("operator");
    expect(apiOrigin.origin).toBe("api");

    // Verify resolveExecStartingOrigin reads the held run turn origin and #1081's dispatch gate enforces it.
    resetRunTurnOriginsForTest();
    const releaseOp = holdRunTurnOrigin("run-exec-op", { origin: "operator", passedOn: false }, "agent:main:main");
    const releaseApi = holdRunTurnOrigin("run-exec-api", { origin: "api", passedOn: false }, "agent:main:main");
    const releaseUnproven = holdRunTurnOrigin(
      "run-exec-unproven",
      { origin: "operator", passedOn: false, doorDefault: true },
      "agent:main:main",
    );
    try {
      expect(resolveExecStartingOrigin({ runId: "run-exec-op" })).toBe("operator");
      expect(resolveExecStartingOrigin({ runId: "run-exec-api" })).toBe("api");
      expect(resolveExecStartingOrigin({ runId: "run-exec-unproven" })).toBe("api");
      expect(resolveExecStartingOrigin(undefined)).toBeUndefined();

      const releaseOpCompletion = holdRunTurnOrigin(
        "run-exec-op-done",
        withSessionPassOnMark(opOrigin, "agent:main:main"),
        "agent:main:main",
      );
      const releaseApiCompletion = holdRunTurnOrigin(
        "run-exec-api-done",
        withSessionPassOnMark(apiOrigin, "agent:main:main"),
        "agent:main:main",
      );
      try {
        const opVerdict = await runBeforeToolCallHook({
          toolName: "providers",
          params: {},
          ctx: {
            agentId: "main",
            sessionKey: "agent:main:main",
            runId: "run-exec-op-done",
            enforceOutsideTurnGate: true,
          },
        });
        const apiVerdict = await runBeforeToolCallHook({
          toolName: "providers",
          params: {},
          ctx: {
            agentId: "main",
            sessionKey: "agent:main:main",
            runId: "run-exec-api-done",
            enforceOutsideTurnGate: true,
          },
        });
        expect(opVerdict.blocked).toBe(false);
        expect(apiVerdict).toEqual({
          blocked: true,
          code: OUTSIDE_TURN_ERROR_CODE,
          reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });
      } finally {
        releaseOpCompletion();
        releaseApiCompletion();
      }
    } finally {
      releaseOp();
      releaseApi();
      releaseUnproven();
      resetRunTurnOriginsForTest();
    }
  });
});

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
        peakMemoryBytes: 1600 * 1024 ** 2,
      }),
    ).toBe(
      "Command stopped to protect Arc from running out of memory after its process tree reached 1600 MiB (limit 1536 MiB). Do not immediately repeat the same command; reduce its concurrency or split the work.",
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
          peakMemoryBytes: 1600 * 1024 ** 2,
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

  // A lightweight kill and a standard-budget kill need OPPOSITE advice, and the
  // failure message could not tell them apart until memoryClass was threaded in.
  // Rendering a document under an explicit lightweight cap is the case from
  // issue #465: it succeeds in the standard class, and the agent was told to
  // split the work instead, which never helps.
  it("tells a lightweight kill to re-run in the standard class", () => {
    const reason = formatExecFailureReason({
      failureKind: "memory-limit",
      exitSignal: "SIGKILL",
      timeoutSec: null,
      memoryLimitBytes: 128 * 1024 ** 2,
      peakMemoryBytes: 152 * 1024 ** 2,
      memoryClass: "lightweight",
    });
    expect(reason).toContain("lightweight");
    expect(reason).toContain("128 MiB");
    expect(reason).toContain("152 MiB");
    expect(reason).toContain("standard");
    // The standard-class advice is actively wrong here: the work does not need
    // splitting, it needs a bigger class.
    expect(reason).not.toContain("split the work");
  });

  it("keeps the split-the-work advice for a standard-class kill", () => {
    const reason = formatExecFailureReason({
      failureKind: "memory-limit",
      exitSignal: "SIGKILL",
      timeoutSec: null,
      memoryLimitBytes: 1536 * 1024 ** 2,
      peakMemoryBytes: 1600 * 1024 ** 2,
      memoryClass: "standard",
    });
    expect(reason).toContain("Do not immediately repeat");
    expect(reason).toContain("split the work");
    // Naming the lightweight class here would invite exactly the wrong retry.
    expect(reason).not.toContain("lightweight");
  });

  // #99: an explicit memoryMiB cap is the caller's own number, so the way out
  // is a bigger cap or none, never "split the work".
  it("tells a memoryMiB kill to raise the cap or drop it", () => {
    const reason = formatExecFailureReason({
      failureKind: "memory-limit",
      exitSignal: "SIGKILL",
      timeoutSec: null,
      memoryLimitBytes: 240 * 1024 ** 2,
      peakMemoryBytes: 252 * 1024 ** 2,
      memoryClass: "explicit",
    });
    expect(reason).toContain("memoryMiB cap");
    expect(reason).toContain("240 MiB");
    expect(reason).toContain("252 MiB");
    expect(reason).toContain("larger memoryMiB");
    expect(reason).not.toContain("split the work");
    expect(reason).not.toContain("lightweight");
  });

  // #811: both used to fall through to "Command aborted by signal SIGTERM",
  // the same words as a kill from outside Player One.
  it.each([
    ["disk-safeguard", "disk safeguard"],
    ["manual-cancel", "process kill"],
  ] as const)("says who stopped a %s exit", (exitReason, who) => {
    const outcome = buildExecExitOutcome({
      exit: {
        reason: exitReason,
        exitCode: null,
        exitSignal: "SIGTERM",
        durationMs: 16_000,
        stdout: "",
        stderr: "",
        timedOut: false,
        noOutputTimedOut: false,
      },
      aggregated: "Encoded 104/201",
      durationMs: 16_000,
      timeoutSec: 600,
    });
    expect(outcome).toMatchObject({ status: "failed", failureKind: exitReason });
    const explanation = outcome.status === "failed" ? (outcome.explanation ?? "") : "";
    expect(explanation).toContain(who);
    expect(explanation).toContain("did not fail on its own");
    expect(explanation).not.toContain("aborted by signal");
    // The explanation is the reason alone; the output stays in `reason`.
    expect(explanation).not.toContain("Encoded 104/201");
  });
});

describe("execSchema", () => {
  it("offers an explicit memoryMiB cap and says it overrides memoryClass (#99)", async () => {
    const { execSchema } = await import("./bash-tools.exec-runtime.js");
    const description = String(execSchema.properties.memoryMiB.description);
    expect(description).toContain("128");
    expect(description).toContain("per-command limit");
    expect(description).toContain("Overrides memoryClass");
    expect(String(execSchema.properties.memoryClass.description)).toContain("memoryMiB");
  });

  it("says beside vaultImport that yieldMs, background and pty are refused with it", async () => {
    // 0.3.230 shakedown, abnormality 12: the tool refused "vaultImport must run
    // synchronously without yieldMs, background or PTY." and nothing in its
    // text had said so; the agent learnt the rule by tripping over it.
    const { execSchema } = await import("./bash-tools.exec-runtime.js");
    const description = String(execSchema.properties.vaultImport.description);
    for (const name of ["yieldMs", "background", "pty"]) {
      expect(description, name).toContain(name);
    }
  });
});

/**
 * A wake starts a turn, and that turn can start more background commands. The
 * budget is what stops a fan-out from feeding itself; see
 * MAX_EXEC_WAKES_PER_SESSION_PER_HOUR in the runtime module.
 */
describe("exec wake budget", () => {
  const SESSION = "agent:ops:budget";

  beforeEach(() => {
    deliverSystemSessionInputMock.mockClear();
    resetExecWakeBudgetsForTests();
    vi.useRealTimers();
  });

  async function finishOne(index: number): Promise<void> {
    const session = createBackgroundSession({ id: `exec-budget-${index}`, sessionKey: SESSION });
    registerExecCompletionCallback({
      session,
      completion: Promise.resolve({
        status: "completed" as const,
        exitCode: 0,
        exitSignal: null,
        durationMs: 5,
        aggregated: `output ${index}`,
        timedOut: false as const,
      }),
      deliver: deliverSystemSessionInputMock,
    });
    await vi.waitFor(() => expect(deliverSystemSessionInputMock).toHaveBeenCalledTimes(index));
  }

  it("wakes the chat six times an hour and holds the rest back", async () => {
    for (let index = 1; index <= 6; index += 1) {
      await finishOne(index);
    }
    expect(deliverSystemSessionInputMock).toHaveBeenCalledTimes(6);

    const seventh = createBackgroundSession({ id: "exec-budget-7", sessionKey: SESSION });
    registerExecCompletionCallback({
      session: seventh,
      completion: Promise.resolve({
        status: "completed" as const,
        exitCode: 0,
        exitSignal: null,
        durationMs: 5,
        aggregated: "seventh",
        timedOut: false as const,
      }),
      deliver: deliverSystemSessionInputMock,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Still six: the seventh is deferred, not dropped and not delivered.
    expect(deliverSystemSessionInputMock).toHaveBeenCalledTimes(6);
  });

  it("keeps a separate budget per chat", async () => {
    for (let index = 1; index <= 6; index += 1) {
      await finishOne(index);
    }
    deliverSystemSessionInputMock.mockClear();

    const other = createBackgroundSession({ id: "exec-other-1", sessionKey: "agent:ops:other" });
    registerExecCompletionCallback({
      session: other,
      completion: Promise.resolve({
        status: "completed" as const,
        exitCode: 0,
        exitSignal: null,
        durationMs: 5,
        aggregated: "other chat",
        timedOut: false as const,
      }),
      deliver: deliverSystemSessionInputMock,
    });

    await vi.waitFor(() => expect(deliverSystemSessionInputMock).toHaveBeenCalledOnce());
  });

  it("delivers one summary for everything held back once the window frees a slot", async () => {
    for (let index = 1; index <= 6; index += 1) {
      await finishOne(index);
    }
    deliverSystemSessionInputMock.mockClear();

    for (const index of [7, 8, 9]) {
      const session = createBackgroundSession({ id: `exec-budget-${index}`, sessionKey: SESSION });
      registerExecCompletionCallback({
        session,
        completion: Promise.resolve({
          status: "completed" as const,
          exitCode: 0,
          exitSignal: null,
          durationMs: 5,
          aggregated: `late ${index}`,
          timedOut: false as const,
        }),
        deliver: deliverSystemSessionInputMock,
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(deliverSystemSessionInputMock).not.toHaveBeenCalled();

    await flushExecWakeSummaryForTests(SESSION, deliverSystemSessionInputMock);

    expect(deliverSystemSessionInputMock).toHaveBeenCalledOnce();
    const call = deliverSystemSessionInputMock.mock.calls[0]?.[0] as {
      idempotencyKey: string;
      input: { text: string; data: { event: string; deferredCount: number } };
    };
    expect(call.idempotencyKey).toBe("exec-completion-summary:exec-budget-7");
    expect(call.input.data).toMatchObject({ event: "summary", deferredCount: 3 });
    expect(call.input.text).toContain("3 more background commands finished");
    expect(call.input.text).toContain("exec-bud");
    expect(call.input.text).toContain(EXEC_COMPLETION_OWN_WORK_NOTE);
  });
});
