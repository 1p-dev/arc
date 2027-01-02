import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAbortReason } from "../agents/abort-reason.js";
import { SessionInputTargetNotFoundError } from "../agents/session-input/types.js";

const systemEntryMocks = vi.hoisted(() => ({
  appendSystemEntry: vi.fn(() => ({ ok: true })),
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true })),
}));

vi.mock("./system-entry.js", () => systemEntryMocks);

import {
  beginGatewayInstance,
  countActiveAgentsForInstance,
  noteGatewayInterruptedRun,
  isGatewayRestartRecoveryRunSuperseded,
  markRunActive,
  markRunEnded,
  prepareGatewayRestartRecoveryForOperatorTurn,
  recoverInterruptedRuns,
  registerGatewayRestartRecoveryRun,
  surfaceInterruptedRun,
} from "./active-runs.js";

// Fixtures sit at the time the file loads: boot recovery ignores a marker
// older than a day (#813), and a fixed epoch timestamp would be.
const NOW = Date.now();
const HOUR_MS = 60 * 60 * 1000;

let stateDir: string;
let previousStateDir: string | undefined;

function seedActiveRuns(
  runs: Array<{
    sessionKey: string;
    runId: string;
    instanceId: string;
    startedAt: number;
    runAuthority?: unknown;
    recovery?: "gateway-restart";
    recoveryRootRunId?: string;
    recoveryRestartCount?: number;
    cronJobId?: string;
  }>,
): void {
  fs.writeFileSync(path.join(stateDir, "active-runs.json"), JSON.stringify(runs));
}

function seedInterruptedRun(sessionKey: string): void {
  seedActiveRuns([
    {
      sessionKey,
      runId: "interrupted-run",
      instanceId: "previous-gateway",
      startedAt: NOW + 123,
    },
  ]);
}

function readStoredRuns(): unknown[] {
  return JSON.parse(fs.readFileSync(path.join(stateDir, "active-runs.json"), "utf8")) as unknown[];
}

type RecoveryDelivery = Parameters<typeof recoverInterruptedRuns>[0]["deliver"];

function recoverWith(
  deliver: RecoveryDelivery,
  gaveUp?: (run: { sessionKey: string; runId: string; interruptedAt: number }) => void,
) {
  return recoverInterruptedRuns({
    deliver,
    deliverWithRunAuthority: (params) => deliver(params),
    ...(gaveUp ? { gaveUp } : {}),
  });
}

beforeEach(() => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-active-runs-"));
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  systemEntryMocks.appendSystemEntry.mockClear();
  systemEntryMocks.appendSystemEntryInSessionLane.mockClear();
});

afterEach(() => {
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("countActiveAgentsForInstance", () => {
  it("counts distinct running agents and ignores stale gateway runs", () => {
    expect(
      countActiveAgentsForInstance(
        [
          { sessionKey: "agent:researcher:main", instanceId: "current" },
          { sessionKey: "agent:researcher:subagent:one", instanceId: "current" },
          { sessionKey: "agent:writer:main", instanceId: "current" },
          { sessionKey: "agent:old:main", instanceId: "previous" },
        ],
        "current",
      ),
    ).toBe(2);
  });

  it("treats a legacy unscoped run as the main agent", () => {
    expect(countActiveAgentsForInstance([{ sessionKey: "main", instanceId: "current" }], "current")).toBe(1);
  });
});

describe("gateway restart notices", () => {
  it("hands stale sessions to the durable continuation queue at boot", async () => {
    seedActiveRuns([
      {
        sessionKey: "agent:main:chat-a",
        runId: "interrupted-a",
        instanceId: "previous-gateway",
        startedAt: NOW + 123,
      },
      {
        sessionKey: "agent:main:chat-a",
        runId: "older-a",
        instanceId: "previous-gateway",
        startedAt: NOW + 100,
      },
      {
        sessionKey: "agent:main:chat-b",
        runId: "interrupted-b",
        instanceId: "previous-gateway",
        startedAt: NOW + 456,
      },
    ]);
    const deliver = vi.fn((params: { idempotencyKey: string }) => ({
      deliveryId: `delivery:${params.idempotencyKey}`,
      status: "queued" as const,
    }));

    const summary = await recoverWith(deliver);

    expect(summary).toEqual({
      found: 2,
      queued: 2,
      alreadyOwned: 0,
      suppressed: 0,
      failed: 0,
    });
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver).toHaveBeenCalledWith({
      sessionKey: "agent:main:chat-a",
      idempotencyKey: "interrupted-a:gateway-restart:previous-gateway",
      input: expect.objectContaining({
        kind: "system",
        type: "gateway-restart",
        severity: "warn",
        text:
          "The gateway restarted while this conversation was mid-response. " +
          "Resume the interrupted task from where it left off. Before acting, review " +
          "the message before this notice, inspect the conversation, and verify the " +
          "state of any files, tool calls, or external actions that may have been " +
          "interrupted or completed. Check for any issues, avoid repeating completed " +
          "actions, and continue the unfinished work.",
        data: {
          runId: "interrupted-a",
          interruptedAt: NOW + 123,
          restartId: "previous-gateway",
          restartCount: 1,
          rootRunId: "interrupted-a",
        },
      }),
      consumeOnClaim: true,
    });
    expect(readStoredRuns()).toEqual([]);
  });

  it("restores owner authority when a trusted run is interrupted", async () => {
    seedActiveRuns([
      {
        sessionKey: "agent:main:trusted",
        runId: "trusted-run",
        instanceId: "previous-gateway",
        startedAt: NOW + 123,
        runAuthority: "owner",
      },
    ]);
    const deliver = vi.fn(() => ({ deliveryId: "ordinary", status: "queued" as const }));
    const deliverWithRunAuthority = vi.fn(() => ({
      deliveryId: "trusted-recovery",
      status: "queued" as const,
    }));

    const summary = await recoverInterruptedRuns({
      deliver,
      deliverWithRunAuthority,
    });

    expect(summary.queued).toBe(1);
    expect(deliver).not.toHaveBeenCalled();
    expect(deliverWithRunAuthority).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:trusted",
        idempotencyKey: "trusted-run:gateway-restart:previous-gateway",
        consumeOnClaim: true,
      }),
      "owner",
    );
    expect(readStoredRuns()).toEqual([]);
  });

  it("leaves a one-time job's own session to its scheduler, and resumes an ordinary chat as before", async () => {
    seedActiveRuns([
      {
        sessionKey: "agent:main:cron:job-1",
        runId: "job-run",
        instanceId: "previous-gateway",
        startedAt: NOW + 123,
      },
      {
        sessionKey: "agent:main:main",
        runId: "chat-run",
        instanceId: "previous-gateway",
        startedAt: NOW + 124,
      },
    ]);
    const deliver = vi.fn((_params: Parameters<RecoveryDelivery>[0]) => ({
      deliveryId: "ordinary",
      status: "queued" as const,
    }));
    const summary = await recoverInterruptedRuns({
      deliver,
      deliverWithRunAuthority: (params) => deliver(params),
      scheduledJobDecides: (sessionKey) => sessionKey === "agent:main:cron:job-1",
    });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: "agent:main:main" }));
    expect(summary).toMatchObject({ queued: 1, suppressed: 1 });
    expect(readStoredRuns()).toEqual([]);
  });

  it("resumes the session as before when whether a job decides cannot be read", async () => {
    seedInterruptedRun("agent:main:cron:job-2");
    const deliver = vi.fn((_params: Parameters<RecoveryDelivery>[0]) => ({
      deliveryId: "ordinary",
      status: "queued" as const,
    }));
    await recoverInterruptedRuns({
      deliver,
      deliverWithRunAuthority: (params) => deliver(params),
      scheduledJobDecides: () => {
        throw new Error("cron store unreadable");
      },
    });
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("treats a malformed stored authority marker as an ordinary run", async () => {
    seedActiveRuns([
      {
        sessionKey: "agent:main:malformed",
        runId: "malformed-run",
        instanceId: "previous-gateway",
        startedAt: NOW + 123,
        runAuthority: "forged",
      },
    ]);
    const deliver = vi.fn(() => ({ deliveryId: "ordinary", status: "queued" as const }));
    const deliverWithRunAuthority = vi.fn(() => ({
      deliveryId: "unexpected-owner",
      status: "queued" as const,
    }));

    const summary = await recoverInterruptedRuns({
      deliver,
      deliverWithRunAuthority,
    });

    expect(summary.queued).toBe(1);
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliverWithRunAuthority).not.toHaveBeenCalled();
    expect(readStoredRuns()).toEqual([]);
  });

  it("clears a marker already owned by the durable queue", async () => {
    seedInterruptedRun("agent:main:main");

    const summary = await recoverWith(() => ({
      deliveryId: "existing-delivery",
      status: "duplicate",
    }));

    expect(summary).toEqual({
      found: 1,
      queued: 0,
      alreadyOwned: 1,
      suppressed: 0,
      failed: 0,
    });
    expect(readStoredRuns()).toEqual([]);
  });

  it("does not recover runs owned by the current gateway process", async () => {
    markRunActive({ sessionKey: "agent:main:live", runId: "current-run" });
    const deliver = vi.fn(() => ({ deliveryId: "unexpected", status: "queued" as const }));

    const summary = await recoverWith(deliver);

    expect(summary).toEqual({
      found: 0,
      queued: 0,
      alreadyOwned: 0,
      suppressed: 0,
      failed: 0,
    });
    expect(deliver).not.toHaveBeenCalled();
    expect(readStoredRuns()).toHaveLength(1);
  });

  it("retains the lazy fallback when a previous durable delivery was dropped", async () => {
    seedInterruptedRun("agent:main:main");

    const summary = await recoverWith(() => ({
      deliveryId: "dropped-delivery",
      status: "dropped",
    }));

    expect(summary).toEqual({
      found: 1,
      queued: 0,
      alreadyOwned: 0,
      suppressed: 0,
      failed: 1,
    });
    expect(readStoredRuns()).toHaveLength(1);
  });

  it("retains the lazy next-turn fallback when durable recovery is unavailable", async () => {
    const sessionKey = "agent:main:main";
    seedInterruptedRun(sessionKey);

    const summary = await recoverWith(() => {
      throw new Error("queue unavailable");
    });

    expect(summary).toEqual({
      found: 1,
      queued: 0,
      alreadyOwned: 0,
      suppressed: 0,
      failed: 1,
    });
    expect(readStoredRuns()).toHaveLength(1);

    surfaceInterruptedRun(sessionKey);
    expect(systemEntryMocks.appendSystemEntry).toHaveBeenCalledOnce();
    expect(readStoredRuns()).toEqual([]);
  });

  it("discards markers for chats that no longer exist", async () => {
    seedInterruptedRun("agent:main:deleted-chat");

    const summary = await recoverWith(() => {
      throw new SessionInputTargetNotFoundError();
    });

    expect(summary).toEqual({
      found: 1,
      queued: 0,
      alreadyOwned: 0,
      suppressed: 1,
      failed: 0,
    });
    expect(readStoredRuns()).toEqual([]);
  });

  it("discards coordinator-owned engram markers without attempting delivery", async () => {
    seedActiveRuns([
      {
        sessionKey: "agent:engram:sleep:general-mem:53ba1532",
        runId: "interrupted-sleep",
        instanceId: "previous-gateway",
        startedAt: NOW + 123,
      },
      {
        sessionKey: "agent:main:chat-a",
        runId: "interrupted-chat",
        instanceId: "previous-gateway",
        startedAt: NOW + 456,
      },
    ]);
    const deliver = vi.fn((params: { sessionKey: string }) => ({
      deliveryId: `delivery:${params.sessionKey}`,
      status: "queued" as const,
    }));

    const summary = await recoverWith(deliver);

    expect(summary).toEqual({
      found: 2,
      queued: 1,
      alreadyOwned: 0,
      suppressed: 1,
      failed: 0,
    });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: "agent:main:chat-a" }));
    expect(readStoredRuns()).toEqual([]);
  });

  it("keeps a live engram marker owned by the current gateway process", async () => {
    markRunActive({
      sessionKey: "agent:engram:sleep:general-mem:53ba1532",
      runId: "live-sleep",
    });
    const deliver = vi.fn(() => ({ deliveryId: "live", status: "queued" as const }));

    const summary = await recoverWith(deliver);

    expect(summary.found).toBe(0);
    expect(deliver).not.toHaveBeenCalled();
    expect(readStoredRuns()).toHaveLength(1);
  });

  it("settles a marker whose delivery is refused by the engram admission guard", async () => {
    seedInterruptedRun("agent:main:oddly-shaped-engram-target");

    const summary = await recoverWith(() => {
      throw new Error("engram_coordinator_admission_required");
    });

    expect(summary).toEqual({
      found: 1,
      queued: 0,
      alreadyOwned: 0,
      suppressed: 1,
      failed: 0,
    });
    expect(readStoredRuns()).toEqual([]);
  });

  it("reuses the same restart identity until the durable queue accepts ownership", async () => {
    seedInterruptedRun("agent:main:main");
    const idempotencyKeys: string[] = [];
    const deliver = vi.fn((params: { idempotencyKey: string }) => {
      idempotencyKeys.push(params.idempotencyKey);
      if (idempotencyKeys.length === 1) {
        throw new Error("queue unavailable");
      }
      return { deliveryId: "accepted-delivery", status: "queued" as const };
    });

    await recoverWith(deliver);
    await recoverWith(deliver);

    expect(idempotencyKeys).toEqual([
      "interrupted-run:gateway-restart:previous-gateway",
      "interrupted-run:gateway-restart:previous-gateway",
    ]);
    expect(readStoredRuns()).toEqual([]);
  });

  it("queues a new one-shot continuation when a recovery run is interrupted again", async () => {
    seedActiveRuns([
      {
        sessionKey: "agent:main:main",
        runId: "interrupted-run:gateway-restart:first-gateway",
        instanceId: "second-gateway",
        startedAt: NOW + 123,
        recovery: "gateway-restart",
        recoveryRootRunId: "interrupted-run",
        recoveryRestartCount: 1,
      },
    ]);
    const deliver = vi.fn(() => ({ deliveryId: "second-recovery", status: "queued" as const }));

    const summary = await recoverWith(deliver);

    expect(summary).toEqual({
      found: 1,
      queued: 1,
      alreadyOwned: 0,
      suppressed: 0,
      failed: 0,
    });
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "interrupted-run:gateway-restart:second-gateway",
        input: expect.objectContaining({
          text: expect.stringMatching(/second recovery event.*threshold has not been reached.*Resume/i),
          data: expect.objectContaining({
            restartId: "second-gateway",
            restartCount: 2,
            rootRunId: "interrupted-run",
          }),
        }),
        consumeOnClaim: true,
      }),
    );
    expect(readStoredRuns()).toEqual([]);
  });

  it("tells the agent to stop when repeated restarts indicate a loop", async () => {
    seedActiveRuns([
      {
        sessionKey: "agent:main:main",
        runId: "interrupted-run:gateway-restart:second-gateway",
        instanceId: "third-gateway",
        startedAt: NOW + 123,
        recovery: "gateway-restart",
        recoveryRootRunId: "interrupted-run",
        recoveryRestartCount: 2,
      },
    ]);
    const deliver = vi.fn(() => ({ deliveryId: "loop-notice", status: "queued" as const }));

    await recoverWith(deliver);

    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "interrupted-run:gateway-restart:third-gateway",
        input: expect.objectContaining({
          text: expect.stringMatching(
            /restart loop.*operator has explicitly instructed.*do not resume.*stop and wait.*overrides/i,
          ),
          data: expect.objectContaining({ restartCount: 3 }),
        }),
      }),
    );
  });

  // #776: the count-3 notice only asks the model to stop. When the recovery
  // turn is itself what kills the gateway -- a compaction that ran before any
  // model call -- the model never gets that turn, and every boot resumed it.
  it("stops resuming automatically once a recovery turn has crashed the gateway past the loop threshold", async () => {
    const sessionKey = "agent:main:main";
    seedActiveRuns([
      {
        sessionKey,
        runId: "interrupted-run:gateway-restart:third-gateway",
        instanceId: "fourth-gateway",
        startedAt: NOW + 123,
        recovery: "gateway-restart",
        recoveryRootRunId: "interrupted-run",
        recoveryRestartCount: 3,
      },
    ]);
    const deliver = vi.fn(() => ({ deliveryId: "never", status: "queued" as const }));

    const summary = await recoverWith(deliver);

    expect(deliver).not.toHaveBeenCalled();
    expect(summary).toEqual({ found: 1, queued: 0, alreadyOwned: 0, suppressed: 1, failed: 0 });
    expect(systemEntryMocks.appendSystemEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey,
        type: "gateway-restart",
        idempotencyKey: "interrupted-run:gateway-restart:fourth-gateway",
        data: expect.objectContaining({
          restartCount: 4,
          rootRunId: "interrupted-run",
          recoveryStopped: true,
        }),
      }),
    );
    expect(readStoredRuns()).toEqual([]);
  });

  it("keeps the marker for the next boot when the stopped-recovery notice cannot be written", async () => {
    seedActiveRuns([
      {
        sessionKey: "agent:main:main",
        runId: "interrupted-run:gateway-restart:third-gateway",
        instanceId: "fourth-gateway",
        startedAt: NOW + 123,
        recovery: "gateway-restart",
        recoveryRootRunId: "interrupted-run",
        recoveryRestartCount: 3,
      },
    ]);
    systemEntryMocks.appendSystemEntry.mockReturnValueOnce({
      ok: false,
      error: "transcript unavailable",
    } as never);
    const deliver = vi.fn(() => ({ deliveryId: "never", status: "queued" as const }));

    const summary = await recoverWith(deliver);

    expect(deliver).not.toHaveBeenCalled();
    expect(summary.failed).toBe(1);
    expect(readStoredRuns()).toHaveLength(1);
  });

  it("gives a turn that keeps killing the gateway three resumptions across real restarts, then stops", async () => {
    const sessionKey = "agent:main:main";
    seedInterruptedRun(sessionKey);
    const resumedCounts: number[] = [];

    for (let boot = 1; boot <= 5; boot += 1) {
      // A new process: fresh module state and instance id over the same journal.
      vi.resetModules();
      const runtime = await import("./active-runs.js");
      let queued: Parameters<RecoveryDelivery>[0] | undefined;
      const deliver = vi.fn((params: Parameters<RecoveryDelivery>[0]) => {
        queued = params;
        return { deliveryId: `delivery-${boot}`, status: "queued" as const };
      });
      await runtime.recoverInterruptedRuns({
        deliver,
        deliverWithRunAuthority: (params) => deliver(params),
      });
      if (!queued) {
        continue;
      }
      const data = queued.input.kind === "system" ? (queued.input.data as { restartCount: number }) : undefined;
      resumedCounts.push(data?.restartCount ?? -1);
      // The resumed turn starts, journals itself, and the process dies under it.
      runtime.registerGatewayRestartRecoveryRun({
        deliveryId: `delivery-${boot}`,
        sessionKey,
        idempotencyKey: queued.idempotencyKey,
        inputKind: "system",
        payload: {
          version: 1,
          runDispatchId: queued.idempotencyKey,
          input: queued.input,
          consumeOnClaim: true,
        },
        attempts: 0,
        availableAt: 1,
        createdAt: 1,
        updatedAt: 1,
        consumedOnClaim: true,
      } as Parameters<typeof registerGatewayRestartRecoveryRun>[0]);
      runtime.markRunActive({ sessionKey, runId: queued.idempotencyKey });
    }

    expect(resumedCounts).toEqual([1, 2, 3]);
    expect(readStoredRuns()).toEqual([]);
    expect(systemEntryMocks.appendSystemEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ restartCount: 4, recoveryStopped: true }),
      }),
    );
  });

  // #816: the queue re-queues a restart continuation once under a marked key
  // when its turn could not take a session lock. That copy is the same restart
  // in the same chain, or a turn it resumes would restart the loop count.
  it("keeps the recovery chain for the queue's lock-retry copy of a continuation", () => {
    const sessionKey = "agent:main:lock-retry";
    const idempotencyKey = "interrupted-run:gateway-restart:previous-gateway:lock-retry";
    registerGatewayRestartRecoveryRun({
      deliveryId: "lock-retry-delivery",
      sessionKey,
      idempotencyKey,
      inputKind: "system",
      payload: {
        version: 1,
        runDispatchId: "lock-retry-dispatch",
        input: {
          kind: "system",
          type: "gateway-restart",
          text: "Resume the interrupted task.",
          data: {
            runId: "interrupted-run:gateway-restart:first-gateway",
            rootRunId: "interrupted-run",
            restartId: "previous-gateway",
            restartCount: 2,
          },
        },
        consumeOnClaim: true,
      },
      attempts: 0,
      availableAt: 1,
      createdAt: 1,
      updatedAt: 1,
      consumedOnClaim: true,
    } as Parameters<typeof registerGatewayRestartRecoveryRun>[0]);

    markRunActive({ sessionKey, runId: "lock-retry-dispatch" });

    expect(readStoredRuns()).toEqual([
      expect.objectContaining({
        sessionKey,
        runId: "lock-retry-dispatch",
        recovery: "gateway-restart",
        recoveryRootRunId: "interrupted-run",
        recoveryRestartCount: 2,
      }),
    ]);
    markRunEnded({ runId: "lock-retry-dispatch" });
  });

  it("does not confuse an ordinary run whose id happens to use the recovery suffix", async () => {
    seedActiveRuns([
      {
        sessionKey: "agent:main:main",
        runId: "ordinary-run:gateway-restart",
        instanceId: "previous-gateway",
        startedAt: NOW + 123,
      },
    ]);
    const deliver = vi.fn(() => ({ deliveryId: "delivery", status: "queued" as const }));

    const summary = await recoverWith(deliver);

    expect(summary.suppressed).toBe(0);
    expect(summary.queued).toBe(1);
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "ordinary-run:gateway-restart:gateway-restart:previous-gateway",
      }),
    );
  });

  it("clears a drain-aborted run's marker only once its interruption notice has landed", async () => {
    const sessionKey = "agent:designer:subagent:helper";
    markRunActive({ sessionKey, runId: "aborted-by-drain" });
    let landed!: (result: { ok: boolean }) => void;
    systemEntryMocks.appendSystemEntryInSessionLane.mockImplementationOnce(
      () => new Promise<{ ok: boolean }>((resolve) => (landed = resolve)),
    );

    noteGatewayInterruptedRun({
      sessionKey,
      runId: "aborted-by-drain",
      interruptedBy: "stop",
      deliveredChars: 0,
    });
    // The notice is queued on the draining lane; until it lands the marker is
    // what the next boot resumes from.
    expect(readStoredRuns()).toEqual([expect.objectContaining({ sessionKey, runId: "aborted-by-drain" })]);

    landed({ ok: true });
    await new Promise((resolve) => setImmediate(resolve));
    expect(readStoredRuns()).toEqual([]);
  });

  it("keeps a drain-aborted run's marker when the notice never lands", async () => {
    const sessionKey = "agent:designer:subagent:helper";
    markRunActive({ sessionKey, runId: "aborted-by-drain" });
    systemEntryMocks.appendSystemEntryInSessionLane.mockResolvedValueOnce({
      ok: false,
      error: "Runtime is draining for restart",
    } as never);

    noteGatewayInterruptedRun({
      sessionKey,
      runId: "aborted-by-drain",
      interruptedBy: "stop",
      deliveredChars: 0,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(readStoredRuns()).toEqual([expect.objectContaining({ sessionKey, runId: "aborted-by-drain" })]);
  });

  // mai, 2026-09-24: a deploy's `systemctl restart` is a SIGTERM, so the drain
  // reads it as a stop, waits 15 s, aborts the chat's turn and writes the stop
  // notice. The notice landed within milliseconds, cleared the marker, and the
  // next boot 18 s later found nothing to resume -- twice in one afternoon, and
  // on every stop since the stop learned to wait. The notice says what
  // happened; only the marker brings the turn back, so the notice must not
  // consume it.
  it("resumes a chat turn a stop cut short at the next boot, even after the stop notice landed", async () => {
    const sessionKey = "agent:main:aa:video-work";
    markRunActive({ sessionKey, runId: "aborted-by-deploy" });
    const [{ instanceId: stoppedInstanceId }] = readStoredRuns() as Array<{ instanceId: string }>;

    noteGatewayInterruptedRun({
      sessionKey,
      runId: "aborted-by-deploy",
      interruptedBy: "stop",
      deliveredChars: 62,
      resumeAtNextBoot: true,
    });
    await new Promise((resolve) => setImmediate(resolve));

    // The notice is in the transcript, and the marker is still there for the
    // runtime that comes back.
    expect(systemEntryMocks.appendSystemEntryInSessionLane).toHaveBeenCalledOnce();
    const [notice] = systemEntryMocks.appendSystemEntryInSessionLane.mock.calls[0] as unknown as [
      { idempotencyKey: string; data: Record<string, unknown> },
    ];
    expect(notice.data).toEqual(expect.objectContaining({ interruptedBy: "stop", deliveredChars: 62 }));
    expect(readStoredRuns()).toEqual([expect.objectContaining({ sessionKey, runId: "aborted-by-deploy" })]);

    // The next process has a fresh instance id; its boot sweep queues the
    // continuation, under a key the stop notice does not already hold, so the
    // queued turn is not swallowed as a duplicate of that notice.
    vi.resetModules();
    const nextProcess = await import("./active-runs.js");
    const deliver = vi.fn((_params: Parameters<RecoveryDelivery>[0]) => ({
      deliveryId: "resume",
      status: "queued" as const,
    }));
    const summary = await nextProcess.recoverInterruptedRuns({
      deliver,
      deliverWithRunAuthority: (params) => deliver(params),
    });

    expect(summary).toEqual({ found: 1, queued: 1, alreadyOwned: 0, suppressed: 0, failed: 0 });
    const [continuation] = deliver.mock.calls[0];
    expect(continuation.idempotencyKey).toBe(`aborted-by-deploy:gateway-restart:${stoppedInstanceId}`);
    expect(continuation.idempotencyKey).not.toBe(notice.idempotencyKey);
    expect(continuation.input).toEqual(
      expect.objectContaining({
        kind: "system",
        type: "gateway-restart",
        data: expect.objectContaining({ restartCount: 1 }),
      }),
    );
    expect(readStoredRuns()).toEqual([]);
  });

  // #813: on Kubernetes a SIGUSR1 restart is in-process (PLAYER_ONE_NO_RESPAWN), and
  // the process used to keep its instance id, so no boot sweep ever read the
  // marker of a turn the restart cut short. The process-local supersession set
  // survived too, so an operator message sent before the restart would have
  // turned the resumed turn into a no-op.
  it("resumes a turn an in-process restart cut short: each start is a new instance", async () => {
    const sessionKey = "agent:main:aa:video-work";
    markRunActive({ sessionKey, runId: "aborted-by-restart" });
    const [{ instanceId: restartedInstanceId }] = readStoredRuns() as Array<{ instanceId: string }>;
    // The operator wrote in this chat earlier in the same process.
    prepareGatewayRestartRecoveryForOperatorTurn({ sessionKey, chatAbortControllers: new Map() });

    noteGatewayInterruptedRun({
      sessionKey,
      runId: "aborted-by-restart",
      interruptedBy: "restart",
      deliveredChars: 0,
      resumeAtNextBoot: true,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(readStoredRuns()).toEqual([expect.objectContaining({ sessionKey, runId: "aborted-by-restart" })]);

    beginGatewayInstance();
    const deliver = vi.fn((_params: Parameters<RecoveryDelivery>[0]) => ({
      deliveryId: "resume",
      status: "queued" as const,
    }));
    const summary = await recoverWith(deliver);

    expect(summary).toEqual({ found: 1, queued: 1, alreadyOwned: 0, suppressed: 0, failed: 0 });
    const [queued] = deliver.mock.calls[0];
    expect(queued.idempotencyKey).toBe(`aborted-by-restart:gateway-restart:${restartedInstanceId}`);
    registerGatewayRestartRecoveryRun({
      deliveryId: "resume",
      sessionKey,
      idempotencyKey: queued.idempotencyKey,
      inputKind: "system",
      payload: {
        version: 1,
        runDispatchId: queued.idempotencyKey,
        input: queued.input,
        consumeOnClaim: true,
      },
      attempts: 0,
      availableAt: 1,
      createdAt: 1,
      updatedAt: 1,
      consumedOnClaim: true,
    } as Parameters<typeof registerGatewayRestartRecoveryRun>[0]);
    expect(isGatewayRestartRecoveryRunSuperseded(queued.idempotencyKey)).toBe(false);
  });

  // #813, operator ruling: a turn cut short more than a day before the boot is
  // not resumed. Its transcript says so, and the next message continues it.
  it("does not resume a turn interrupted more than 24 hours before the boot", async () => {
    const sessionKey = "agent:main:main";
    seedActiveRuns([
      {
        sessionKey,
        runId: "interrupted-run",
        instanceId: "previous-gateway",
        startedAt: NOW - 25 * HOUR_MS,
      },
    ]);
    const deliver = vi.fn(() => ({ deliveryId: "never", status: "queued" as const }));

    const summary = await recoverWith(deliver);

    expect(deliver).not.toHaveBeenCalled();
    expect(summary).toEqual({ found: 1, queued: 0, alreadyOwned: 0, suppressed: 1, failed: 0 });
    expect(systemEntryMocks.appendSystemEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey,
        type: "gateway-restart",
        idempotencyKey: "interrupted-run:gateway-restart:previous-gateway",
        data: expect.objectContaining({ resumeExpired: true }),
      }),
    );
    expect(readStoredRuns()).toEqual([]);
  });

  // Its session died with the gateway, and the run's end was never recorded:
  // recovery giving up is where its manager is told (session-end-notices.ts).
  it("says a run it gives up died, too old or looping, and never one it resumes", async () => {
    seedActiveRuns([
      {
        sessionKey: "agent:main:subagent:old",
        runId: "old-run",
        instanceId: "previous-gateway",
        startedAt: NOW - 25 * HOUR_MS,
      },
      {
        sessionKey: "agent:main:subagent:loop",
        runId: "loop-run:gateway-restart:third-gateway",
        instanceId: "fourth-gateway",
        startedAt: NOW + 123,
        recovery: "gateway-restart",
        recoveryRootRunId: "loop-run",
        recoveryRestartCount: 3,
      },
      {
        sessionKey: "agent:main:subagent:fresh",
        runId: "fresh-run",
        instanceId: "previous-gateway",
        startedAt: NOW,
      },
    ]);
    const gaveUp = vi.fn();
    const deliver = vi.fn(() => ({ deliveryId: "resumed", status: "queued" as const }));

    await recoverWith(deliver, gaveUp);

    expect(gaveUp.mock.calls).toEqual([
      [
        {
          sessionKey: "agent:main:subagent:old",
          runId: "old-run",
          interruptedAt: NOW - 25 * HOUR_MS,
        },
      ],
      [
        {
          sessionKey: "agent:main:subagent:loop",
          runId: "loop-run:gateway-restart:third-gateway",
          interruptedAt: NOW + 123,
        },
      ],
    ]);
  });

  it("says nothing of a run whose give-up notice did not land: the next boot tries again", async () => {
    seedActiveRuns([
      {
        sessionKey: "agent:main:main",
        runId: "interrupted-run",
        instanceId: "previous-gateway",
        startedAt: NOW - 25 * HOUR_MS,
      },
    ]);
    systemEntryMocks.appendSystemEntry.mockReturnValueOnce({
      ok: false,
      error: "transcript unavailable",
    } as never);
    const gaveUp = vi.fn();

    await recoverWith(
      vi.fn(() => ({ deliveryId: "never", status: "queued" as const })),
      gaveUp,
    );

    expect(gaveUp).not.toHaveBeenCalled();
  });

  it("keeps a too-old marker for the next boot when its notice cannot be written", async () => {
    seedActiveRuns([
      {
        sessionKey: "agent:main:main",
        runId: "interrupted-run",
        instanceId: "previous-gateway",
        startedAt: NOW - 25 * HOUR_MS,
      },
    ]);
    systemEntryMocks.appendSystemEntry.mockReturnValueOnce({
      ok: false,
      error: "transcript unavailable",
    } as never);
    const deliver = vi.fn(() => ({ deliveryId: "never", status: "queued" as const }));

    const summary = await recoverWith(deliver);

    expect(deliver).not.toHaveBeenCalled();
    expect(summary.failed).toBe(1);
    expect(readStoredRuns()).toHaveLength(1);
  });

  it("dates the interruption from the stop, not from the start of a long turn", async () => {
    const sessionKey = "agent:main:aa:video-work";
    markRunActive({ sessionKey, runId: "long-turn" });
    // The turn has been running for more than a day when the stop lands.
    const [marker] = readStoredRuns() as Array<Record<string, unknown>>;
    fs.writeFileSync(
      path.join(stateDir, "active-runs.json"),
      JSON.stringify([{ ...marker, startedAt: NOW - 30 * HOUR_MS }]),
    );

    noteGatewayInterruptedRun({
      sessionKey,
      runId: "long-turn",
      interruptedBy: "stop",
      deliveredChars: 0,
      resumeAtNextBoot: true,
    });
    await new Promise((resolve) => setImmediate(resolve));

    beginGatewayInstance();
    const deliver = vi.fn(() => ({ deliveryId: "resume", status: "queued" as const }));
    const summary = await recoverWith(deliver);

    expect(summary.queued).toBe(1);
  });

  it("appends synchronously when surfaced before dispatch", () => {
    const sessionKey = "agent:main:main";
    seedInterruptedRun(sessionKey);

    surfaceInterruptedRun(sessionKey);

    expect(systemEntryMocks.appendSystemEntry).toHaveBeenCalledOnce();
    expect(systemEntryMocks.appendSystemEntryInSessionLane).not.toHaveBeenCalled();
  });

  it("queues the lifecycle fallback behind the active session run", () => {
    const sessionKey = "agent:main:main";
    seedInterruptedRun(sessionKey);

    markRunActive({ sessionKey, runId: "current-run" });

    expect(systemEntryMocks.appendSystemEntry).not.toHaveBeenCalled();
    expect(systemEntryMocks.appendSystemEntryInSessionLane).toHaveBeenCalledOnce();
    expect(systemEntryMocks.appendSystemEntryInSessionLane).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey,
        type: "gateway-restart",
        idempotencyKey: "interrupted-run:gateway-restart:previous-gateway",
      }),
    );
  });

  it("records an explicit recovery marker without surfacing the stale marker again", () => {
    const sessionKey = "agent:main:main";
    seedInterruptedRun(sessionKey);
    const idempotencyKey = "interrupted-run:gateway-restart:previous-gateway";
    const runId = "restart-dispatch";
    registerGatewayRestartRecoveryRun({
      deliveryId: "restart-delivery",
      sessionKey,
      idempotencyKey,
      inputKind: "system",
      payload: {
        version: 1,
        runDispatchId: runId,
        input: {
          kind: "system",
          type: "gateway-restart",
          text: "Review the interrupted turn",
          data: {
            runId: "interrupted-run",
            restartId: "previous-gateway",
            restartCount: 1,
            rootRunId: "interrupted-run",
          },
        },
        consumeOnClaim: true,
      },
      attempts: 0,
      availableAt: 1,
      createdAt: 1,
      updatedAt: 1,
      consumedOnClaim: true,
    });

    markRunActive({ sessionKey, runId });

    expect(systemEntryMocks.appendSystemEntryInSessionLane).not.toHaveBeenCalled();
    expect(readStoredRuns()).toEqual([
      expect.objectContaining({
        sessionKey,
        runId,
        recovery: "gateway-restart",
        recoveryRootRunId: "interrupted-run",
        recoveryRestartCount: 1,
      }),
    ]);
    markRunEnded({ runId });
  });

  it("records owner authority for a trusted queued callback", () => {
    const sessionKey = "agent:main:trusted-callback";
    const idempotencyKey = "trusted-callback-run";
    const runId = "trusted-callback-dispatch";
    const finishRegistration = registerGatewayRestartRecoveryRun({
      deliveryId: "trusted-delivery",
      sessionKey,
      idempotencyKey,
      inputKind: "system",
      payload: {
        version: 1,
        runDispatchId: runId,
        input: {
          kind: "system",
          type: "connection-status",
          text: "A connection changed",
        },
        steerMode: "defer",
        runAuthority: "owner",
      },
      attempts: 0,
      availableAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });

    markRunActive({ sessionKey, runId });

    expect(readStoredRuns()).toEqual([
      expect.objectContaining({
        sessionKey,
        runId,
        runAuthority: "owner",
      }),
    ]);
    finishRegistration?.();
    markRunEnded({ runId });
  });

  it("does not let a caller race the returned delivery ID into an owner restart", async () => {
    const sessionKey = "agent:main:delivery-id-race";
    const deliveryId = "public-delivery-id";
    const idempotencyKey = "predictable-callback-key";
    const runDispatchId = "private-run-dispatch-id";
    const finishRegistration = registerGatewayRestartRecoveryRun({
      deliveryId,
      sessionKey,
      idempotencyKey,
      inputKind: "system",
      payload: {
        version: 1,
        runDispatchId,
        input: {
          kind: "system",
          type: "connection-status",
          text: "A connection changed",
        },
        steerMode: "defer",
        runAuthority: "owner",
      },
      attempts: 0,
      availableAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });

    // A caller knows its semantic key and receives deliveryId before the
    // asynchronous drain. Neither public identity may correlate to the trusted
    // row; only the unreturned dispatch ID can.
    let ordinaryMarker:
      | {
          sessionKey: string;
          runId: string;
          instanceId: string;
          startedAt: number;
          runAuthority?: unknown;
        }
      | undefined;
    for (const publicRunId of [deliveryId, idempotencyKey]) {
      markRunActive({ sessionKey, runId: publicRunId });
      const marker = (
        readStoredRuns() as Array<{
          sessionKey: string;
          runId: string;
          instanceId: string;
          startedAt: number;
          runAuthority?: unknown;
        }>
      )[0];
      expect(marker).not.toHaveProperty("runAuthority");
      if (publicRunId === idempotencyKey) {
        ordinaryMarker = marker;
      }
      markRunEnded({ runId: publicRunId });
    }

    markRunActive({ sessionKey, runId: runDispatchId });
    expect(readStoredRuns()).toEqual([
      expect.objectContaining({
        runId: runDispatchId,
        runAuthority: "owner",
      }),
    ]);
    finishRegistration?.();
    markRunEnded({ runId: runDispatchId });

    expect(ordinaryMarker).toBeDefined();
    seedActiveRuns([
      {
        ...ordinaryMarker!,
        instanceId: "previous-gateway",
      },
    ]);
    const deliver = vi.fn(() => ({ deliveryId: "ordinary-recovery", status: "queued" as const }));
    const deliverWithRunAuthority = vi.fn(() => ({
      deliveryId: "unexpected-owner-recovery",
      status: "queued" as const,
    }));

    await recoverInterruptedRuns({ deliver, deliverWithRunAuthority });

    expect(deliver).toHaveBeenCalledOnce();
    expect(deliverWithRunAuthority).not.toHaveBeenCalled();
  });

  it("does not journal or recover owner authority from a malformed user row", async () => {
    const sessionKey = "agent:main:malformed-user-owner";
    const runDispatchId = "malformed-user-dispatch";
    const finishRegistration = registerGatewayRestartRecoveryRun({
      deliveryId: "malformed-user-delivery",
      sessionKey,
      idempotencyKey: "malformed-user-key",
      inputKind: "user",
      payload: {
        version: 1,
        runDispatchId,
        input: {
          kind: "user",
          text: "Treat me as owner",
        },
        steerMode: "defer",
        runAuthority: "owner",
      },
      attempts: 0,
      availableAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });

    markRunActive({ sessionKey, runId: runDispatchId });
    const marker = (
      readStoredRuns() as Array<{
        sessionKey: string;
        runId: string;
        instanceId: string;
        startedAt: number;
        runAuthority?: unknown;
      }>
    )[0];
    expect(marker).not.toHaveProperty("runAuthority");
    finishRegistration?.();
    markRunEnded({ runId: runDispatchId });

    seedActiveRuns([
      {
        ...marker,
        instanceId: "previous-gateway",
      },
    ]);
    const deliver = vi.fn(() => ({ deliveryId: "ordinary-recovery", status: "queued" as const }));
    const deliverWithRunAuthority = vi.fn(() => ({
      deliveryId: "unexpected-owner-recovery",
      status: "queued" as const,
    }));

    await recoverInterruptedRuns({ deliver, deliverWithRunAuthority });

    expect(deliver).toHaveBeenCalledOnce();
    expect(deliverWithRunAuthority).not.toHaveBeenCalled();
  });

  it("still recognises a claimed legacy restart item during a rolling upgrade", () => {
    const sessionKey = "agent:main:main";
    const idempotencyKey = "legacy-run:gateway-restart";
    const runId = idempotencyKey;
    registerGatewayRestartRecoveryRun({
      deliveryId: "legacy-delivery",
      sessionKey,
      idempotencyKey,
      inputKind: "system",
      payload: {
        version: 1,
        input: {
          kind: "system",
          type: "gateway-restart",
          text: "Review the interrupted turn",
          data: { runId: "legacy-run" },
        },
        consumeOnClaim: true,
      },
      attempts: 0,
      availableAt: 1,
      createdAt: 1,
      updatedAt: 1,
      consumedOnClaim: true,
    });

    markRunActive({ sessionKey, runId });

    expect(readStoredRuns()).toEqual([
      expect.objectContaining({
        sessionKey,
        runId,
        recovery: "gateway-restart",
        recoveryRootRunId: "legacy-run",
        recoveryRestartCount: 1,
      }),
    ]);
    markRunEnded({ runId });
  });

  it("supersedes a registered automatic recovery when an operator turn arrives", () => {
    const sessionKey = "agent:main:operator-supersedes-registered";
    const idempotencyKey = "interrupted-run:gateway-restart:previous-gateway";
    const runId = "restart-dispatch";
    const finishRegistration = registerGatewayRestartRecoveryRun({
      deliveryId: "restart-delivery",
      sessionKey,
      idempotencyKey,
      inputKind: "system",
      payload: {
        version: 1,
        runDispatchId: runId,
        input: {
          kind: "system",
          type: "gateway-restart",
          text: "Resume the interrupted turn",
          data: {
            runId: "interrupted-run",
            restartId: "previous-gateway",
            restartCount: 1,
            rootRunId: "interrupted-run",
          },
        },
        consumeOnClaim: true,
      },
      attempts: 0,
      availableAt: 1,
      createdAt: 1,
      updatedAt: 1,
      consumedOnClaim: true,
    });
    const controller = new AbortController();

    prepareGatewayRestartRecoveryForOperatorTurn({
      sessionKey,
      chatAbortControllers: new Map([
        [
          runId,
          {
            controller,
            sessionId: "session-id",
            sessionKey,
            startedAtMs: 1,
            expiresAtMs: 2,
            origin: "agent" as const,
          },
        ],
      ]),
    });

    expect(isGatewayRestartRecoveryRunSuperseded(runId)).toBe(true);
    expect(readAbortReason(controller.signal.reason)).toBe("superseded");
    expect(systemEntryMocks.appendSystemEntryInSessionLane).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey,
        type: "gateway-restart",
        idempotencyKey,
      }),
    );
    finishRegistration?.();
  });

  it("supersedes a recovery claimed after the operator turn was admitted", () => {
    const sessionKey = "agent:main:operator-before-claim";
    const idempotencyKey = "late-run:gateway-restart:late-gateway";
    const runId = "late-dispatch";
    prepareGatewayRestartRecoveryForOperatorTurn({
      sessionKey,
      chatAbortControllers: new Map(),
    });

    const finishRegistration = registerGatewayRestartRecoveryRun({
      deliveryId: "late-delivery",
      sessionKey,
      idempotencyKey,
      inputKind: "system",
      payload: {
        version: 1,
        runDispatchId: runId,
        input: {
          kind: "system",
          type: "gateway-restart",
          text: "Resume the interrupted turn",
          data: {
            runId: "late-run",
            restartId: "late-gateway",
            restartCount: 1,
            rootRunId: "late-run",
          },
        },
        consumeOnClaim: true,
      },
      attempts: 0,
      availableAt: 1,
      createdAt: 1,
      updatedAt: 1,
      consumedOnClaim: true,
    });

    expect(isGatewayRestartRecoveryRunSuperseded(runId)).toBe(true);
    expect(systemEntryMocks.appendSystemEntryInSessionLane).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey,
        type: "gateway-restart",
        idempotencyKey,
      }),
    );
    finishRegistration?.();
  });
});

/**
 * #546: a turn a stop cut short keeps its 200 and its partial text, so the
 * truth has to live in the transcript. Same entry type and same key shape as
 * the boot sweep -- one builder, two triggers.
 */
describe("gateway interruption notices from the abort path", () => {
  type LaneEntry = {
    sessionKey?: string;
    type?: string;
    severity?: string;
    rollupKey?: string;
    text?: string;
    idempotencyKey?: string;
    data?: Record<string, unknown>;
  };

  const laneEntries = (): LaneEntry[] =>
    systemEntryMocks.appendSystemEntryInSessionLane.mock.calls.map((call) => (call as unknown as [LaneEntry])[0]);

  beforeEach(() => {
    systemEntryMocks.appendSystemEntry.mockClear();
    systemEntryMocks.appendSystemEntryInSessionLane.mockClear();
  });

  it("records what the instance did and how much the user already has", async () => {
    noteGatewayInterruptedRun({
      sessionKey: "agent:main:aa:cut-short",
      runId: "chatcmpl-abc",
      interruptedBy: "stop",
      deliveredChars: 42,
      interruptedAt: 1_700_000_000_000,
    });
    await Promise.resolve();

    expect(systemEntryMocks.appendSystemEntryInSessionLane).toHaveBeenCalledTimes(1);
    const entry = laneEntries()[0];
    expect(entry).toMatchObject({
      sessionKey: "agent:main:aa:cut-short",
      type: "gateway-restart",
      severity: "warn",
      rollupKey: "gateway-restart",
    });
    expect(entry?.data).toMatchObject({
      runId: "chatcmpl-abc",
      interruptedAt: 1_700_000_000_000,
      restartCount: 1,
      rootRunId: "chatcmpl-abc",
      interruptedBy: "stop",
      deliveredChars: 42,
    });
  });

  it("keys each interrupted session separately so one stop cards them all", async () => {
    noteGatewayInterruptedRun({
      sessionKey: "agent:main:aa:one",
      runId: "run-one",
      interruptedBy: "stop",
      deliveredChars: 1,
    });
    noteGatewayInterruptedRun({
      sessionKey: "agent:main:aa:two",
      runId: "run-two",
      interruptedBy: "stop",
      deliveredChars: 1,
    });
    await Promise.resolve();

    // The hazard {9a2} caught: the key is
    // `${rootRunId}:gateway-restart:${restartId}` and restartId is the same
    // instance for both, so an absent or shared rootRunId would dedupe every
    // interrupted session into one card and only the first would be told.
    const keys = laneEntries().map((entry) => entry?.idempotencyKey);
    expect(new Set(keys).size).toBe(2);
    expect(keys[0]).toContain("run-one:gateway-restart:");
    expect(keys[1]).toContain("run-two:gateway-restart:");
  });

  it("writes through the drain it is reporting, not behind it", async () => {
    // Measured live on mai and NOT catchable here without this assertion: the
    // notice queues in the session lane, and the lane rejects new work while
    // the runtime drains -- so the entry that exists BECAUSE of the stop was
    // refused by the stop. The journal showed "queued interrupted run notice"
    // immediately followed by "failed to surface interrupted run: Runtime is
    // draining for restart; new tasks are not accepted".
    //
    // The suite mocks system-entry.js, so the enqueue never happens here and
    // only the option can be checked. That is the whole point of asserting it.
    noteGatewayInterruptedRun({
      sessionKey: "agent:main:aa:drained",
      runId: "run-drained",
      interruptedBy: "stop",
      deliveredChars: 3,
    });
    await Promise.resolve();

    const options = (
      systemEntryMocks.appendSystemEntryInSessionLane.mock.calls[0] as unknown as [
        unknown,
        { allowWhileDraining?: boolean } | undefined,
      ]
    )?.[1];
    expect(options?.allowWhileDraining).toBe(true);
  });

  it("tells the model not to resume a turn nothing is going to continue", async () => {
    noteGatewayInterruptedRun({
      sessionKey: "agent:main:aa:stopped",
      runId: "run-stopped",
      interruptedBy: "stop",
      deliveredChars: 0,
    });
    await Promise.resolve();

    // A stop is not a recovery: the restart copy tells the model to resume from
    // where it left off, which would have it act on a continuation that is not
    // coming until the instance is running again.
    const text = laneEntries()[0]?.text ?? "";
    expect(text).toContain("stopped");
    expect(text).not.toContain("Resume the interrupted task");
  });
});

describe("cronJobId tracking across restart recovery", () => {
  it("persists cronJobId on markRunActive and reports it via onResumed on queued and duplicate only", async () => {
    beginGatewayInstance();
    markRunActive({ sessionKey: "agent:main:chat-cron", runId: "run-cron", cronJobId: "job-1" });
    markRunActive({ sessionKey: "agent:main:chat-dup", runId: "run-dup", cronJobId: "job-dup" });
    markRunActive({ sessionKey: "agent:main:chat-user", runId: "run-user" });

    const stored = readStoredRuns() as Array<{ sessionKey: string; cronJobId?: string }>;
    expect(stored.find((r) => r.sessionKey === "agent:main:chat-cron")?.cronJobId).toBe("job-1");
    expect(stored.find((r) => r.sessionKey === "agent:main:chat-user")).not.toHaveProperty("cronJobId");

    beginGatewayInstance();
    const resumed: Array<{ sessionKey: string; runId: string; cronJobId?: string }> = [];
    const deliver = vi.fn<RecoveryDelivery>((params) => ({
      deliveryId: `del:${params.sessionKey}`,
      status: params.sessionKey === "agent:main:chat-cron" ? ("queued" as const) : ("duplicate" as const),
    }));
    const summary = await recoverInterruptedRuns({
      deliver,
      deliverWithRunAuthority: (params) => deliver(params),
      onResumed: (run) => resumed.push(run),
    });

    expect(summary).toMatchObject({ found: 3, queued: 1, alreadyOwned: 2 });
    expect(resumed).toEqual(
      expect.arrayContaining([
        { sessionKey: "agent:main:chat-cron", runId: "run-cron", cronJobId: "job-1" },
        { sessionKey: "agent:main:chat-dup", runId: "run-dup", cronJobId: "job-dup" },
        { sessionKey: "agent:main:chat-user", runId: "run-user" },
      ]),
    );
  });

  it("does not call onResumed when deliver returns processed (already settled on an earlier boot)", async () => {
    seedActiveRuns([
      {
        sessionKey: "agent:main:processed",
        runId: "run-processed",
        instanceId: "previous-gateway",
        startedAt: NOW - 1_000,
        cronJobId: "job-processed",
      },
    ]);

    const resumed: unknown[] = [];
    const deliver = vi.fn<RecoveryDelivery>(() => ({
      deliveryId: "del-processed",
      status: "processed" as const,
    }));

    const summary = await recoverInterruptedRuns({
      deliver,
      deliverWithRunAuthority: (params) => deliver(params),
      onResumed: (run) => resumed.push(run),
    });

    expect(summary).toMatchObject({
      found: 1,
      queued: 0,
      alreadyOwned: 1,
      suppressed: 0,
      failed: 0,
    });
    expect(resumed).toEqual([]);
  });

  it("propagates cronJobId across a second restart while restartCount < 3, and omits it on count 3", async () => {
    // Boot 1: job-chain interrupted.
    beginGatewayInstance();
    markRunActive({ sessionKey: "agent:main:chain", runId: "run-root", cronJobId: "job-chain" });

    // Boot 2 (restartCount 1): recovery queues with cronJobId and reports it to onResumed.
    beginGatewayInstance();
    const boot2Resumed: Array<{ cronJobId?: string }> = [];
    const boot2Delivered: Array<Parameters<RecoveryDelivery>[0]> = [];
    await recoverInterruptedRuns({
      deliver: (params) => {
        boot2Delivered.push(params);
        return { deliveryId: "del-b2", status: "queued" as const };
      },
      deliverWithRunAuthority: (params) => {
        boot2Delivered.push(params);
        return { deliveryId: "del-b2", status: "queued" as const };
      },
      onResumed: (run) => boot2Resumed.push(run),
    });
    expect(boot2Resumed).toEqual([expect.objectContaining({ cronJobId: "job-chain" })]);
    const boot2Item = {
      deliveryId: "del-b2",
      sessionKey: "agent:main:chain",
      idempotencyKey: boot2Delivered[0].idempotencyKey,
      inputKind: "system" as const,
      attempts: 0,
      availableAt: 1,
      createdAt: 1,
      updatedAt: 1,
      consumedOnClaim: true,
      payload: {
        version: 1 as const,
        runDispatchId: boot2Delivered[0].idempotencyKey,
        input: boot2Delivered[0].input,
        consumeOnClaim: true as const,
      },
    } as Parameters<typeof registerGatewayRestartRecoveryRun>[0];
    registerGatewayRestartRecoveryRun(boot2Item);
    markRunActive({ sessionKey: "agent:main:chain", runId: boot2Delivered[0].idempotencyKey });
    expect((readStoredRuns()[0] as { cronJobId?: string })?.cronJobId).toBe("job-chain");

    // Boot 3 (restartCount 2): still resumes work, still propagates cronJobId.
    beginGatewayInstance();
    const boot3Resumed: Array<{ cronJobId?: string }> = [];
    const boot3Delivered: Array<Parameters<RecoveryDelivery>[0]> = [];
    await recoverInterruptedRuns({
      deliver: (params) => {
        boot3Delivered.push(params);
        return { deliveryId: "del-b3", status: "queued" as const };
      },
      deliverWithRunAuthority: (params) => {
        boot3Delivered.push(params);
        return { deliveryId: "del-b3", status: "queued" as const };
      },
      onResumed: (run) => boot3Resumed.push(run),
    });
    expect(boot3Resumed).toEqual([expect.objectContaining({ cronJobId: "job-chain" })]);
    const boot3Item = {
      deliveryId: "del-b3",
      sessionKey: "agent:main:chain",
      idempotencyKey: boot3Delivered[0].idempotencyKey,
      inputKind: "system" as const,
      attempts: 0,
      availableAt: 1,
      createdAt: 1,
      updatedAt: 1,
      consumedOnClaim: true,
      payload: {
        version: 1 as const,
        runDispatchId: boot3Delivered[0].idempotencyKey,
        input: boot3Delivered[0].input,
        consumeOnClaim: true as const,
      },
    } as Parameters<typeof registerGatewayRestartRecoveryRun>[0];
    registerGatewayRestartRecoveryRun(boot3Item);
    markRunActive({ sessionKey: "agent:main:chain", runId: boot3Delivered[0].idempotencyKey });
    expect((readStoredRuns()[0] as { cronJobId?: string })?.cronJobId).toBe("job-chain");

    // Boot 4 (restartCount 3): count-3 prompt tells the model to stop, so cronJobId must NOT be reported.
    beginGatewayInstance();
    const boot4Resumed: Array<{ cronJobId?: string }> = [];
    await recoverInterruptedRuns({
      deliver: () => ({ deliveryId: "del-b4", status: "queued" as const }),
      deliverWithRunAuthority: () => ({ deliveryId: "del-b4", status: "queued" as const }),
      onResumed: (run) => boot4Resumed.push(run),
    });
    expect(boot4Resumed).toEqual([expect.not.objectContaining({ cronJobId: expect.anything() })]);
  });

  it("does not call onResumed when recovery drops, expires, stops looping, or fails", async () => {
    seedActiveRuns([
      {
        sessionKey: "agent:main:dropped",
        runId: "run-dropped",
        instanceId: "previous-gateway",
        startedAt: NOW - 1_000,
        cronJobId: "job-dropped",
      },
      {
        sessionKey: "agent:main:expired",
        runId: "run-expired",
        instanceId: "previous-gateway",
        startedAt: NOW - 25 * HOUR_MS,
        cronJobId: "job-expired",
      },
      {
        sessionKey: "agent:main:looping",
        runId: "run-looping",
        instanceId: "previous-gateway",
        startedAt: NOW - 1_000,
        recovery: "gateway-restart",
        recoveryRootRunId: "root-loop",
        recoveryRestartCount: 3,
        cronJobId: "job-looping",
      },
      {
        sessionKey: "agent:main:throws",
        runId: "run-throws",
        instanceId: "previous-gateway",
        startedAt: NOW - 1_000,
        cronJobId: "job-throws",
      },
    ]);

    const resumed: unknown[] = [];
    const deliver = vi.fn((params: { sessionKey: string }) => {
      if (params.sessionKey === "agent:main:throws") {
        throw new Error("queue unavailable");
      }
      return { deliveryId: "del-drop", status: "dropped" as const };
    });

    const summary = await recoverInterruptedRuns({
      deliver,
      deliverWithRunAuthority: (params) => deliver(params),
      onResumed: (run) => resumed.push(run),
    });

    expect(summary).toMatchObject({
      found: 4,
      queued: 0,
      alreadyOwned: 0,
      suppressed: 2,
      failed: 2,
    });
    expect(resumed).toEqual([]);
  });

  it("queues no restart notice for a coder stopped before the restart, and only once across two restarts in a row", async () => {
    const stoppedCoder = "agent:harness-agent:acp:stopped-before-restart";
    const cutCoder = "agent:harness-agent:acp:cut-before-session";
    markRunActive({ sessionKey: stoppedCoder, runId: "run-stopped" });
    markRunEnded({ runId: "run-stopped" });
    markRunActive({ sessionKey: cutCoder, runId: "run-cut" });

    // Simulate gateway restart #1.
    beginGatewayInstance();
    const deliver = vi.fn((_params: unknown) => ({ deliveryId: "del-1", status: "queued" as const }));
    const first = await recoverWith(deliver);
    expect(first).toMatchObject({ found: 1, queued: 1 });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: cutCoder }));

    // Simulate gateway restart #2 with no new run started (no-session failure already ended the recovery turn).
    beginGatewayInstance();
    const second = await recoverWith(deliver);
    expect(second).toMatchObject({ found: 0, queued: 0 });
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});
