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
  countActiveAgentsForInstance,
  isGatewayRestartRecoveryRunSuperseded,
  markRunActive,
  markRunEnded,
  prepareGatewayRestartRecoveryForOperatorTurn,
  recoverInterruptedRuns,
  registerGatewayRestartRecoveryRun,
  surfaceInterruptedRun,
} from "./active-runs.js";

let stateDir: string;
let previousStateDir: string | undefined;

function seedActiveRuns(
  runs: Array<{
    sessionKey: string;
    runId: string;
    instanceId: string;
    startedAt: number;
    recovery?: "gateway-restart";
    recoveryRootRunId?: string;
    recoveryRestartCount?: number;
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
      startedAt: 123,
    },
  ]);
}

function readStoredRuns(): unknown[] {
  return JSON.parse(fs.readFileSync(path.join(stateDir, "active-runs.json"), "utf8")) as unknown[];
}

beforeEach(() => {
  previousStateDir = process.env.OPENCLAW_STATE_DIR;
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-active-runs-"));
  process.env.OPENCLAW_STATE_DIR = stateDir;
  systemEntryMocks.appendSystemEntry.mockClear();
  systemEntryMocks.appendSystemEntryInSessionLane.mockClear();
});

afterEach(() => {
  if (previousStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = previousStateDir;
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
    expect(
      countActiveAgentsForInstance([{ sessionKey: "main", instanceId: "current" }], "current"),
    ).toBe(1);
  });
});

describe("gateway restart notices", () => {
  it("hands stale sessions to the durable continuation queue at boot", async () => {
    seedActiveRuns([
      {
        sessionKey: "agent:main:chat-a",
        runId: "interrupted-a",
        instanceId: "previous-gateway",
        startedAt: 123,
      },
      {
        sessionKey: "agent:main:chat-a",
        runId: "older-a",
        instanceId: "previous-gateway",
        startedAt: 100,
      },
      {
        sessionKey: "agent:main:chat-b",
        runId: "interrupted-b",
        instanceId: "previous-gateway",
        startedAt: 456,
      },
    ]);
    const deliver = vi.fn((params: { idempotencyKey: string }) => ({
      deliveryId: `delivery:${params.idempotencyKey}`,
      status: "queued" as const,
    }));

    const summary = await recoverInterruptedRuns(deliver);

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
          interruptedAt: 123,
          restartId: "previous-gateway",
          restartCount: 1,
          rootRunId: "interrupted-a",
        },
      }),
      consumeOnClaim: true,
    });
    expect(readStoredRuns()).toEqual([]);
  });

  it("clears a marker already owned by the durable queue", async () => {
    seedInterruptedRun("agent:main:main");

    const summary = await recoverInterruptedRuns(() => ({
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

    const summary = await recoverInterruptedRuns(deliver);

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

    const summary = await recoverInterruptedRuns(() => ({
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

    const summary = await recoverInterruptedRuns(() => {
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

    const summary = await recoverInterruptedRuns(() => {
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

    await recoverInterruptedRuns(deliver);
    await recoverInterruptedRuns(deliver);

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
        startedAt: 123,
        recovery: "gateway-restart",
        recoveryRootRunId: "interrupted-run",
        recoveryRestartCount: 1,
      },
    ]);
    const deliver = vi.fn(() => ({ deliveryId: "second-recovery", status: "queued" as const }));

    const summary = await recoverInterruptedRuns(deliver);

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
          text: expect.stringMatching(
            /second recovery event.*threshold has not been reached.*Resume/i,
          ),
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
        startedAt: 123,
        recovery: "gateway-restart",
        recoveryRootRunId: "interrupted-run",
        recoveryRestartCount: 2,
      },
    ]);
    const deliver = vi.fn(() => ({ deliveryId: "loop-notice", status: "queued" as const }));

    await recoverInterruptedRuns(deliver);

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

  it("does not confuse an ordinary run whose id happens to use the recovery suffix", async () => {
    seedActiveRuns([
      {
        sessionKey: "agent:main:main",
        runId: "ordinary-run:gateway-restart",
        instanceId: "previous-gateway",
        startedAt: 123,
      },
    ]);
    const deliver = vi.fn(() => ({ deliveryId: "delivery", status: "queued" as const }));

    const summary = await recoverInterruptedRuns(deliver);

    expect(summary.suppressed).toBe(0);
    expect(summary.queued).toBe(1);
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "ordinary-run:gateway-restart:gateway-restart:previous-gateway",
      }),
    );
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
    const runId = "interrupted-run:gateway-restart:previous-gateway";
    registerGatewayRestartRecoveryRun({
      deliveryId: "restart-delivery",
      sessionKey,
      idempotencyKey: runId,
      inputKind: "system",
      payload: {
        version: 1,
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

  it("still recognises a claimed legacy restart item during a rolling upgrade", () => {
    const sessionKey = "agent:main:main";
    const runId = "legacy-run:gateway-restart";
    registerGatewayRestartRecoveryRun({
      deliveryId: "legacy-delivery",
      sessionKey,
      idempotencyKey: runId,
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
    const runId = "interrupted-run:gateway-restart:previous-gateway";
    const finishRegistration = registerGatewayRestartRecoveryRun({
      deliveryId: "restart-delivery",
      sessionKey,
      idempotencyKey: runId,
      inputKind: "system",
      payload: {
        version: 1,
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
        idempotencyKey: runId,
      }),
    );
    finishRegistration?.();
  });

  it("supersedes a recovery claimed after the operator turn was admitted", () => {
    const sessionKey = "agent:main:operator-before-claim";
    const runId = "late-run:gateway-restart:late-gateway";
    prepareGatewayRestartRecoveryForOperatorTurn({
      sessionKey,
      chatAbortControllers: new Map(),
    });

    const finishRegistration = registerGatewayRestartRecoveryRun({
      deliveryId: "late-delivery",
      sessionKey,
      idempotencyKey: runId,
      inputKind: "system",
      payload: {
        version: 1,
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
        idempotencyKey: runId,
      }),
    );
    finishRegistration?.();
  });
});
