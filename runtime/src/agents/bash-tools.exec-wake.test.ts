// The exec producer's half of the durable wake: what a record carries, how a
// pid is proved to be the same process after a restart, and what the chat is
// told when it cannot be.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pidAlive = vi.fn((_pid: number) => true);
const procStartTime = vi.fn((_pid: number): number | null => 4242);
vi.mock("../shared/pid-alive.js", () => ({
  isPidAlive: (pid: number) => pidAlive(pid),
  getProcessStartTime: (pid: number) => procStartTime(pid),
}));

const notifyOnExitSetting = vi.fn((): boolean | undefined => undefined);
// Spread the real module: the ledger's delivery graph reaches config.js too, and
// a partial factory would break it on a property this suite never mentions.
vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => ({ tools: { exec: { notifyOnExit: notifyOnExitSetting() } } }) as unknown as PlayerOneConfig,
  };
});

import type { PlayerOneConfig } from "../config/config.js";
import type { ProcessSession } from "./bash-process-registry.js";
import {
  createExecWakeSend,
  EXEC_WAKE_KIND,
  execWakeIdempotencyKey,
  type ExecWakePayload,
  flushExecWakeSummaryForTests,
  pollExecWakePidWatchesForTests,
  registerExecExitWake,
  registerExecWakeHandler,
  resetExecWakeBudgetsForTests,
  resetExecWakeWatchesForTests,
} from "./bash-tools.exec-wake.js";
import {
  describeDurableWake,
  durableWakeScopeKey,
  getDurableWake,
  listDurableWakes,
  reloadDurableWakes,
  resetDurableWakeLedgerForTests,
  setDurableWakeLedgerPathForTests,
} from "./durable-wake-ledger.js";
import type { DeliverSessionInputParams } from "./session-input/types.js";

let tmpDir: string;

function session(overrides: Partial<ProcessSession> = {}): ProcessSession {
  return {
    id: "exec-session-1",
    command: "sleep 600",
    sessionKey: "agent:ops:main",
    scopeKey: "agent:ops:main",
    notifyOnExit: true,
    pid: 4242,
    startedAt: 1_700_000_000_000,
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

function payloadOf(key: string): ExecWakePayload {
  const record = getDurableWake(key);
  if (!record) {
    throw new Error(`no ledger record for ${key}`);
  }
  return record.payload as unknown as ExecWakePayload;
}

beforeEach(() => {
  pidAlive.mockReset();
  pidAlive.mockReturnValue(true);
  procStartTime.mockReset();
  procStartTime.mockReturnValue(4242);
  notifyOnExitSetting.mockReset();
  notifyOnExitSetting.mockReturnValue(undefined);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "exec-wake-"));
  resetDurableWakeLedgerForTests();
  setDurableWakeLedgerPathForTests(path.join(tmpDir, "wake-ledger.json"));
  registerExecWakeHandler();
  resetExecWakeBudgetsForTests();
  resetExecWakeWatchesForTests();
});

afterEach(() => {
  resetExecWakeWatchesForTests();
  resetExecWakeBudgetsForTests();
  resetDurableWakeLedgerForTests();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("what a background exec puts on disk", () => {
  it("records the process, its pid identity, the command and the chat", () => {
    registerExecExitWake(session());

    const record = getDurableWake("exec-completion:exec-session-1");
    expect(record).toMatchObject({
      kind: EXEC_WAKE_KIND,
      sessionKey: "agent:ops:main",
      agentId: "ops",
      attempts: 0,
      state: "pending",
    });
    expect(payloadOf("exec-completion:exec-session-1")).toMatchObject({
      processId: "exec-session-1",
      pid: 4242,
      pidStartTime: 4242,
      pidStartTimeSource: "proc",
      command: "sleep 600",
      startedAt: 1_700_000_000_000,
      notifyOnExit: true,
      scopeKey: "agent:ops:main",
    });
  });

  it("uses the same idempotency key the live delivery uses", () => {
    registerExecExitWake(session());

    expect(execWakeIdempotencyKey("exec-session-1")).toBe("exec-completion:exec-session-1");
    expect(getDurableWake("exec-completion:exec-session-1")).toBeDefined();
  });

  it("truncates the command to 200 characters", () => {
    registerExecExitWake(session({ command: "x".repeat(500) }));

    expect(payloadOf("exec-completion:exec-session-1").command).toHaveLength(200);
  });

  it("falls back to the registration timestamp, with a note, when /proc cannot be read", () => {
    procStartTime.mockReturnValue(null);

    registerExecExitWake(session());

    const payload = payloadOf("exec-completion:exec-session-1");
    expect(payload.pidStartTimeSource).toBe("registration");
    expect(payload.pidStartTimeNote).toContain("cannot prove the pid is the same process");
    expect(payload.pidStartTime).toBeGreaterThan(1_700_000_000_000);
  });

  it("records nothing for a run with no chat to wake", () => {
    registerExecExitWake(session({ sessionKey: undefined }));

    expect(listDurableWakes()).toHaveLength(0);
  });

  it("describes and scopes a record for the process tool with the full session name", () => {
    registerExecExitWake(session());
    const record = getDurableWake("exec-completion:exec-session-1")!;

    expect(payloadOf("exec-completion:exec-session-1").label).toBe("exec-session-1 sleep 600");
    expect(describeDurableWake(record)).toBe("exec exec-session-1 (pid 4242) sleep 600");
    expect(durableWakeScopeKey(record)).toBe("agent:ops:main");
  });
});

describe("reload: a process that is still running", () => {
  it("re-arms a live pid whose start time still matches, and wakes the chat when it ends", async () => {
    registerExecExitWake(session());
    const sent: Array<{ idempotencyKey: string; text: string; summaryLine?: string }> = [];

    const summary = await reloadDurableWakes({
      gapMs: 0,
      send: async ({ idempotencyKey, wake }) => {
        sent.push({ idempotencyKey, text: wake.text, summaryLine: wake.summaryLine });
        return "delivered";
      },
    });

    expect(summary.rearmed).toBe(1);
    expect(sent).toHaveLength(0);

    // The process goes away. It was reparented when the old gateway died, so
    // the poll is the only thing that can notice.
    pidAlive.mockReturnValue(false);
    pollExecWakePidWatchesForTests();
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(sent[0].idempotencyKey).toBe("exec-completion:exec-session-1");
    expect(sent[0].text).toContain("Exec finished (exec-session-1,");
    expect(sent[0].summaryLine).toBe("Exec finished (exec-session-1, exit code unknown after a gateway restart)");
    expect(sent[0].text).toContain("exit code unknown");
    expect(sent[0].text).toContain("the gateway restarted while it was running");
    expect(getDurableWake("exec-completion:exec-session-1")).toBeUndefined();
  });

  it("charges a second attempt for the delivery that follows a re-arm", async () => {
    let attemptsAtSend: number | undefined;
    registerExecExitWake(session());

    await reloadDurableWakes({
      gapMs: 0,
      send: async ({ idempotencyKey }) => {
        attemptsAtSend = getDurableWake(idempotencyKey)?.attempts;
        return "delivered";
      },
    });
    // The re-arm itself is one act, charged before the pid was even read.
    expect(getDurableWake("exec-completion:exec-session-1")?.attempts).toBe(1);

    pidAlive.mockReturnValue(false);
    pollExecWakePidWatchesForTests();
    await vi.waitFor(() => expect(attemptsAtSend).toBe(2));
  });
});

describe("reload: a process that is not there any more", () => {
  it("says the exit status was not captured, and that no output was kept", async () => {
    registerExecExitWake(session());
    pidAlive.mockReturnValue(false);
    const sent: Array<{ idempotencyKey: string; text: string; summaryLine?: string; data?: Record<string, unknown> }> =
      [];

    const summary = await reloadDurableWakes({
      gapMs: 0,
      send: async ({ idempotencyKey, wake }) => {
        sent.push({ idempotencyKey, text: wake.text, summaryLine: wake.summaryLine, data: wake.data });
        return "delivered";
      },
    });

    expect(summary.delivered).toBe(1);
    expect(summary.rearmed).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0].idempotencyKey).toBe("exec-completion:exec-session-1");
    expect(sent[0].text).toContain("Exec finished while the gateway was restarting (exec-session-1,");
    expect(sent[0].summaryLine).toBe("Exec finished (exec-session-1, exit code unknown after a gateway restart)");
    expect(sent[0].text).toContain("finished while the gateway was restarting");
    expect(sent[0].text).toContain("exit code unknown");
    expect(sent[0].text).toContain("No output was kept");
    expect(sent[0].text).toContain("sleep 600");
    expect(sent[0].data).toMatchObject({ event: "restart-recovered", exitCode: null, outputRetained: false });
  });

  it("never adopts a recycled pid: alive, but a different process", async () => {
    registerExecExitWake(session());
    pidAlive.mockReturnValue(true);
    // Same pid, a start time from after the reboot: somebody else's process.
    procStartTime.mockReturnValue(999_999);
    const sent: string[] = [];

    const summary = await reloadDurableWakes({
      gapMs: 0,
      send: async ({ wake }) => {
        sent.push(wake.text);
        return "delivered";
      },
    });

    expect(summary.rearmed).toBe(0);
    expect(summary.delivered).toBe(1);
    expect(sent[0]).toContain("finished while the gateway was restarting");
  });

  it("never adopts a pid whose identity was never proved", async () => {
    // /proc was unreadable at registration, so the stored number is a clock
    // reading, not an identity. A live pid here proves nothing.
    procStartTime.mockReturnValue(null);
    registerExecExitWake(session());
    pidAlive.mockReturnValue(true);
    procStartTime.mockReturnValue(4242);

    const summary = await reloadDurableWakes({ gapMs: 0, send: async () => "delivered" });

    expect(summary.rearmed).toBe(0);
    expect(summary.delivered).toBe(1);
  });

  it("wakes nothing for a run that never had a pid", async () => {
    registerExecExitWake(session({ pid: undefined }));

    const summary = await reloadDurableWakes({ gapMs: 0, send: async () => "delivered" });

    expect(summary.rearmed).toBe(0);
    expect(summary.delivered).toBe(1);
  });
});

describe("the operator's off switch", () => {
  it("drops the whole queue when tools.exec.notifyOnExit is false at reload time", async () => {
    registerExecExitWake(session());
    registerExecExitWake(session({ id: "exec-session-2" }));
    notifyOnExitSetting.mockReturnValue(false);
    const send = vi.fn(async () => "delivered" as const);

    const summary = await reloadDurableWakes({ gapMs: 0, send });

    expect(summary.disabled).toBe(2);
    expect(send).not.toHaveBeenCalled();
    expect(listDurableWakes()).toHaveLength(0);
  });

  it("keeps the queue when the setting is absent, which means on", async () => {
    registerExecExitWake(session());
    pidAlive.mockReturnValue(false);

    const summary = await reloadDurableWakes({ gapMs: 0, send: async () => "delivered" });

    expect(summary.disabled).toBe(0);
    expect(summary.delivered).toBe(1);
  });
});

describe("the per-chat wake budget and the ledger together", () => {
  it("retires the ledger records the summary reported, so a reload does not repeat them", async () => {
    const deliver = vi.fn(async (_params: DeliverSessionInputParams) => ({
      deliveryId: "d1",
      status: "queued" as const,
    }));
    for (let i = 0; i < 8; i += 1) {
      registerExecExitWake(session({ id: `exec-${i}` }));
    }
    pidAlive.mockReturnValue(false);
    const send = createExecWakeSend(deliver as never);

    // Six get their own wake; the rest are deferred into the summary.
    for (let i = 0; i < 8; i += 1) {
      await send({
        sessionKey: "agent:ops:main",
        idempotencyKey: execWakeIdempotencyKey(`exec-${i}`),
        wake: { type: "exec-event", text: `Exec completed (exec-${i})`, summaryLine: `Exec completed (exec-${i})` },
      });
    }

    // The two deferred records are still on the ledger: nothing has told the
    // chat about them yet, and a restart before the summary must not lose them.
    expect(
      listDurableWakes()
        .map((r) => r.idempotencyKey)
        .toSorted(),
    ).toEqual([
      "exec-completion:exec-0",
      "exec-completion:exec-1",
      "exec-completion:exec-2",
      "exec-completion:exec-3",
      "exec-completion:exec-4",
      "exec-completion:exec-5",
      "exec-completion:exec-6",
      "exec-completion:exec-7",
    ]);

    await flushExecWakeSummaryForTests("agent:ops:main", deliver);

    // Six own wakes plus the one summary; the summary is the last of them.
    expect(deliver).toHaveBeenCalledTimes(7);
    expect(deliver.mock.calls.at(-1)?.[0]).toMatchObject({
      idempotencyKey: expect.stringContaining("exec-completion-summary:"),
    });
    expect(listDurableWakes()).toHaveLength(8 - 2);
  });

  it("preserves starting turn origin across restart reload and deferred wake summaries", async () => {
    const deliver = vi.fn(async (_params: DeliverSessionInputParams) => ({
      deliveryId: "d1",
      status: "queued" as const,
    }));
    registerExecExitWake(session({ id: "exec-restart-api", origin: "api" }));
    pidAlive.mockReturnValue(false);

    const summary = await reloadDurableWakes({ gapMs: 0, send: createExecWakeSend(deliver as never) });
    expect(summary.delivered).toBe(1);
    expect(deliver.mock.calls[0]?.[0]).toMatchObject({
      input: {
        type: "exec-event",
        origin: "api",
      },
    });

    // Exhaust the 6-wake budget with operator wakes, then defer an outside wake and verify the summary carries the outside origin.
    const send = createExecWakeSend(deliver as never);
    for (let i = 0; i < 6; i += 1) {
      await send({
        sessionKey: "agent:ops:main",
        idempotencyKey: execWakeIdempotencyKey(`op-${i}`),
        wake: { type: "exec-event", text: `Exec completed (op-${i})`, origin: "operator" },
      });
    }
    const deferredOutcome = await send({
      sessionKey: "agent:ops:main",
      idempotencyKey: execWakeIdempotencyKey("ext-deferred"),
      wake: { type: "exec-event", text: "Exec completed (ext-deferred)", origin: "api" },
    });
    expect(deferredOutcome).toBe("deferred");

    await flushExecWakeSummaryForTests("agent:ops:main", deliver);
    expect(deliver.mock.calls.at(-1)?.[0]).toMatchObject({
      idempotencyKey: expect.stringContaining("exec-completion-summary:"),
      input: {
        type: "exec-event",
        origin: "api",
      },
    });
  });
});
