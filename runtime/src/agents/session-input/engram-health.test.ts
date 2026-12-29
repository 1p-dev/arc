import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertEngramExecutionAdmission,
  createEngramContinuationAdmission,
  createEngramHealthAdmission,
  withEngramRunAdmission,
} from "../../engram/admission.js";
import {
  claimNextEngram,
  enqueueEngram,
  importLegacyEngramSettings,
  markEngramHealthCheckSent,
  markEngramRunning,
  prepareEngramLaunch,
  recordEngramCheckpoint,
} from "../../engram/store.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import { OUTAGE_MAX_ATTEMPTS } from "./outage-retry.js";
import { createSessionInputQueueStore } from "./store.js";

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn(),
  steerSystemEntryIntoActiveRun: vi.fn(
    (
      _sessionId: string,
      _entry: unknown,
      _opts?: { onDrained?: () => void; onLost?: (reason: string) => void },
    ): boolean => false,
  ),
  steerIntoActiveRun: vi.fn((): boolean => false),
  appendSystemEntryInSessionLane: vi.fn(async (_params: { sessionKey: string }) => ({ ok: true })),
  adoptSessionInputRun: vi.fn(() => true),
}));

vi.mock("../../engram/coordinator.js", () => ({
  getEngramCoordinator: () => ({ adoptSessionInputRun: mocks.adoptSessionInputRun }),
}));

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: mocks.loadSessionEntry,
}));

vi.mock("../steering.js", () => ({
  steerSystemEntryIntoActiveRun: mocks.steerSystemEntryIntoActiveRun,
  steerIntoActiveRun: mocks.steerIntoActiveRun,
}));

vi.mock("../../gateway/system-entry.js", () => ({
  appendSystemEntryInSessionLane: mocks.appendSystemEntryInSessionLane,
}));

import { createGatewaySessionInputDeliveryService } from "./gateway.js";

const openDatabases: DatabaseSync[] = [];

function createDb(): DatabaseSync {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  openDatabases.push(db);
  return db;
}

function prepareRunningHealthCheck(db: DatabaseSync, capabilityNow?: () => number) {
  const now = Date.now();
  const owner = "coordinator:health-test";
  importLegacyEngramSettings(
    [
      {
        slug: "test-memory",
        title: "Test memory",
        sleepEnabled: true,
        thresholdFiles: 1,
        thresholdMinutes: 60,
      },
    ],
    db,
  );
  const queued = enqueueEngram({ slug: "test-memory", triggerKind: "automatic", reason: "files", priority: 1 }, db);
  const claimNow = now + 1_000;
  const claimed = claimNextEngram(2, owner, 5 * 60_000, claimNow, db);
  if (!claimed) {
    throw new Error("test claim failed");
  }
  const sessionKey = `agent:engram:sleep:test-memory:${queued.id}`;
  prepareEngramLaunch(
    {
      queueId: queued.id,
      sessionKey,
      targetBinding: {
        memoryId: "memory:test-memory",
        bindingVersion: 1,
        rootFingerprint: "root:test-memory",
        workspaceId: "workspace:test-memory",
        basePath: null,
        foldSourceId: "fold:test-memory",
        foldProjectSlug: "test-memory",
        foldProjectId: "fold-project:test-memory",
        foldEndpointUrl: null,
        layout: "two-zone",
        indexedRoot: "memory",
        excludedRoots: [],
        zones: [{ path: "inbox", policy: "curated" }],
      },
      pendingSnapshot: ["inbox/note.md"],
      leaseOwner: owner,
      leaseExpiresAt: claimNow + 5 * 60_000,
    },
    db,
  );
  markEngramRunning(
    {
      queueId: queued.id,
      runId: queued.id,
      agentRunId: "agent-run:health-test",
      leaseOwner: owner,
    },
    db,
  );
  const marked = markEngramHealthCheckSent({ queueId: queued.id, leaseOwner: owner, now: claimNow + 10 * 60_000 }, db);
  const idempotencyKey = `engram-health:${marked.id}:${marked.healthCheckDeadline}`;
  return {
    owner,
    marked,
    sessionKey,
    idempotencyKey,
    capability: createEngramHealthAdmission(
      {
        queueId: marked.id,
        sessionKey,
        leaseOwner: owner,
        healthCheckDeadline: marked.healthCheckDeadline!,
        idempotencyKey,
        ...(capabilityNow ? { now: capabilityNow } : {}),
      },
      db,
    ),
  };
}

afterEach(() => {
  mocks.loadSessionEntry.mockReset();
  mocks.steerSystemEntryIntoActiveRun.mockReset();
  mocks.steerSystemEntryIntoActiveRun.mockReturnValue(false);
  mocks.steerIntoActiveRun.mockReset();
  mocks.steerIntoActiveRun.mockReturnValue(false);
  mocks.appendSystemEntryInSessionLane.mockClear();
  mocks.adoptSessionInputRun.mockReset();
  mocks.adoptSessionInputRun.mockReturnValue(true);
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
});

describe("Engram durable health input admission", () => {
  it("does not recover a persisted Engram row without its in-process capability", async () => {
    const db = createDb();
    const health = prepareRunningHealthCheck(db);
    mocks.loadSessionEntry.mockReturnValue({
      cfg: { agents: { list: [{ id: "engram" }] } },
      entry: { sessionId: "engram-recovered-session" },
      canonicalKey: health.sessionKey,
      storePath: "missing-sessions.db",
    });
    mocks.steerSystemEntryIntoActiveRun.mockReturnValue(true);
    const store = createSessionInputQueueStore(db);
    store.enqueue({
      sessionKey: health.sessionKey,
      idempotencyKey: health.idempotencyKey,
      input: {
        kind: "system",
        type: "system-notice",
        text: "Recovered health check without authority",
      },
    });
    const run = vi.fn(async () => ({ runId: "must-not-run" }));
    const service = createGatewaySessionInputDeliveryService({
      store,
      logger: { warn: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: run,
    });

    service.start();
    await service.drainNow();
    await service.waitForIdle();
    service.stop();

    expect(mocks.steerSystemEntryIntoActiveRun).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("keeps authority out of durable JSON and restores it for the same-process queued turn", async () => {
    const db = createDb();
    const health = prepareRunningHealthCheck(db);
    mocks.loadSessionEntry.mockReturnValue({
      cfg: { agents: { list: [{ id: "engram" }] } },
      entry: { sessionId: "engram-health-session" },
      canonicalKey: health.sessionKey,
      storePath: "missing-sessions.db",
    });

    const run = vi.fn(async (params: SubagentRunParams) => {
      await withEngramRunAdmission(
        {
          agentId: "engram",
          sessionKey: params.sessionKey,
          capability: params.engramAdmission,
        },
        async () => {
          assertEngramExecutionAdmission({
            agentId: "engram",
            sessionKey: params.sessionKey,
          });
        },
      );
      return { runId: "health-follow-up" };
    });
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: {
        waitForRun: vi.fn(async () => ({ status: "ok" as const })),
      },
      runFromStoredAuthority: (params) => run(params),
    });

    const receipt = await service.deliver({
      sessionKey: health.sessionKey,
      idempotencyKey: health.idempotencyKey,
      consumeOnClaim: true,
      engramAdmission: health.capability,
      input: {
        kind: "system",
        type: "system-notice",
        text: "Gateway health check",
        data: { kind: "engram-health-check" },
        suppressAssistantDisplay: true,
      },
    });
    expect(receipt.status).toBe("queued");

    const stored = db
      .prepare("SELECT payload_json FROM session_input_queue WHERE delivery_id = ?")
      .get(receipt.deliveryId) as { payload_json: string };
    expect(stored.payload_json).not.toContain("engramAdmission");
    expect(stored.payload_json).not.toContain("coordinator:health-test");

    service.start();
    await service.drainNow();
    await service.waitForIdle();
    service.stop();

    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]?.[0].engramAdmission).toBe(health.capability);
  });

  it("revalidates an in-process capability before steering into an active run", async () => {
    const db = createDb();
    let now = Date.now();
    const health = prepareRunningHealthCheck(db, () => now);
    mocks.loadSessionEntry.mockReturnValue({
      cfg: { agents: { list: [{ id: "engram" }] } },
      entry: { sessionId: "engram-expired-session" },
      canonicalKey: health.sessionKey,
      storePath: "missing-sessions.db",
    });
    mocks.steerSystemEntryIntoActiveRun.mockReturnValue(true);
    const run = vi.fn(async () => ({ runId: "must-not-run" }));
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: run,
    });

    expect(
      (
        await service.deliver({
          sessionKey: health.sessionKey,
          idempotencyKey: health.idempotencyKey,
          consumeOnClaim: true,
          engramAdmission: health.capability,
          input: {
            kind: "system",
            type: "system-notice",
            text: "Do not steer after the coordinator lease expires",
          },
        })
      ).status,
    ).toBe("queued");
    now = health.marked.healthCheckDeadline! + 1;

    service.start();
    await service.drainNow();
    await service.waitForIdle();
    service.stop();

    expect(mocks.steerSystemEntryIntoActiveRun).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
});

describe("Engram summarise_file continuation admission", () => {
  it.each([
    {
      label: "legacy user summary",
      input: {
        kind: "user" as const,
        text: "# SUMMARY OF CHUNK 1\nPrepared summary",
        inputProvenance: { kind: "inter_session" as const, sourceTool: "summarise_file" },
      },
    },
    {
      label: "prepared system summary",
      input: {
        kind: "system" as const,
        type: "prepared-agent-result" as const,
        text: "# SUMMARY OF CHUNK 1\nPrepared summary",
        data: { sourceTool: "summarise_file" },
      },
    },
  ])("starts the queued $label on the Engram lane and adopts its run", async ({ input }) => {
    const db = createDb();
    const active = prepareRunningHealthCheck(db);
    const idempotencyKey = "summarise-file:test:chunk:1";
    const capability = createEngramContinuationAdmission(
      {
        queueId: active.marked.id,
        sessionKey: active.sessionKey,
        leaseOwner: active.owner,
        expiresAt: active.marked.leaseExpiresAt!,
        idempotencyKey,
      },
      db,
    );
    mocks.loadSessionEntry.mockReturnValue({
      cfg: { agents: { list: [{ id: "engram" }] } },
      entry: { sessionId: "engram-summary-session" },
      canonicalKey: active.sessionKey,
      storePath: "missing-sessions.db",
    });
    const run = vi.fn(async (params: SubagentRunParams) => {
      await withEngramRunAdmission(
        {
          agentId: "engram",
          sessionKey: params.sessionKey,
          capability: params.engramAdmission,
        },
        async () => {
          assertEngramExecutionAdmission({
            agentId: "engram",
            sessionKey: params.sessionKey,
          });
        },
      );
      return { runId: "summary-continuation" };
    });
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: {
        waitForRun: vi.fn(async () => ({ status: "ok" as const })),
      },
      runFromStoredAuthority: (params) => run(params),
    });

    expect(
      (
        await service.deliver({
          sessionKey: active.sessionKey,
          idempotencyKey,
          engramAdmission: capability,
          input,
        })
      ).status,
    ).toBe("queued");

    service.start();
    await service.drainNow();
    await service.waitForIdle();
    service.stop();

    expect(run.mock.calls[0]?.[0]).toMatchObject({
      lane: "engram",
      engramAdmission: capability,
    });
    expect(mocks.adoptSessionInputRun).toHaveBeenCalledWith(active.sessionKey, "summary-continuation");
  });
});

describe("Engram health check reaches a run that is still working (old tracker #627)", () => {
  /**
   * The failure this reproduces: `markEngramHealthCheckSent` arms the reply
   * deadline, a single steer is attempted, the run happens not to be streaming
   * at that instant, and the check falls back to a queued turn that cannot run
   * until the run ends. On the customer's instance that turned the 10-min/5-min
   * watchdog into a hard 15-minute ceiling; across 777 sessions on two
   * instances the check was never once delivered mid-run and
   * `memory_system_sleep_checkpoint` never once succeeded.
   */
  function freshHealthAdmission(db: DatabaseSync, health: ReturnType<typeof prepareRunningHealthCheck>): object {
    return createEngramHealthAdmission(
      {
        queueId: health.marked.id,
        sessionKey: health.sessionKey,
        leaseOwner: health.owner,
        healthCheckDeadline: health.marked.healthCheckDeadline!,
        idempotencyKey: health.idempotencyKey,
      },
      db,
    );
  }

  function healthDelivery(health: ReturnType<typeof prepareRunningHealthCheck>) {
    return {
      sessionKey: health.sessionKey,
      idempotencyKey: health.idempotencyKey,
      steerMode: "interrupt" as const,
      steerRetry: { attempts: 5, delayMs: 100 },
      engramAdmission: health.capability,
      input: {
        kind: "system" as const,
        type: "system-notice" as const,
        text: "Gateway health check: confirm this Engram pass is healthy, or report the blocking error.",
        data: { kind: "engram-health-check" },
        suppressAssistantDisplay: true,
      },
    };
  }

  it("retries the steer until the run is streaming, instead of waiting for the run to end", async () => {
    const db = createDb();
    const health = prepareRunningHealthCheck(db);
    mocks.loadSessionEntry.mockReturnValue({
      cfg: { agents: { list: [{ id: "engram" }] } },
      entry: { sessionId: "engram-mid-turn-session" },
      canonicalKey: health.sessionKey,
      storePath: "missing-sessions.db",
    });

    // The run is between a tool result and its next streamed token: the steer
    // gate refuses (`not_streaming`) and then, moments later, accepts.
    let attempts = 0;
    mocks.steerSystemEntryIntoActiveRun.mockImplementation((_sessionId, _entry, opts) => {
      attempts += 1;
      if (attempts < 3) {
        return false;
      }
      opts?.onDrained?.();
      return true;
    });

    const queuedTurn = vi.fn(async () => ({ runId: "must-not-start-a-new-turn" }));
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: queuedTurn,
    });

    service.start();
    const receipt = await service.deliver(healthDelivery(health));
    expect(receipt.status).toBe("queued");
    await service.waitForIdle();
    service.stop();

    expect(attempts).toBe(3);
    // The whole point: the model is asked DURING the run, not given a fresh
    // turn after it is over.
    expect(queuedTurn).not.toHaveBeenCalled();

    // And the acknowledgement the model can now make actually clears the
    // deadline, which is what stops the watchdog faulting a working run.
    const checkpointed = recordEngramCheckpoint({ queueId: health.marked.id, leaseOwner: health.owner }, db);
    expect(checkpointed.healthCheckDeadline).toBeNull();
    expect(checkpointed.nextHealthCheckAt).not.toBeNull();
  });

  it("falls back to a queued turn once the retry budget is spent", async () => {
    const db = createDb();
    const health = prepareRunningHealthCheck(db);
    mocks.loadSessionEntry.mockReturnValue({
      cfg: { agents: { list: [{ id: "engram" }] } },
      entry: { sessionId: "engram-wedged-session" },
      canonicalKey: health.sessionKey,
      storePath: "missing-sessions.db",
    });
    mocks.steerSystemEntryIntoActiveRun.mockReturnValue(false);

    const queuedTurn = vi.fn(async () => ({ runId: "health-follow-up" }));
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: queuedTurn,
    });

    service.start();
    await service.deliver({
      ...healthDelivery(health),
      steerRetry: { attempts: 2, delayMs: 100 },
    });
    await service.waitForIdle();
    service.stop();

    // Three from the interrupt worker (the first plus the two-attempt budget),
    // then the one the ordinary drain has always made before falling back. The
    // fallback is untouched, so a run that never accepts a steer is never
    // stranded.
    expect(mocks.steerSystemEntryIntoActiveRun).toHaveBeenCalledTimes(4);
    expect(queuedTurn).toHaveBeenCalledOnce();
  });

  it("stops retrying the moment the target itself rejects the steer", async () => {
    // A plain refusal means "not streaming right now" and is worth waiting
    // out. A THROWN steer means the admission is dead -- the run was aborted
    // -- and on mai the first fix hammered that every two seconds for ninety
    // seconds (old tracker #627).
    const db = createDb();
    const health = prepareRunningHealthCheck(db);
    mocks.loadSessionEntry.mockReturnValue({
      cfg: { agents: { list: [{ id: "engram" }] } },
      entry: { sessionId: "engram-aborted-session" },
      canonicalKey: health.sessionKey,
      storePath: "missing-sessions.db",
    });
    let attempts = 0;
    mocks.steerSystemEntryIntoActiveRun.mockImplementation(() => {
      attempts += 1;
      if (attempts === 1) {
        return false;
      }
      throw new Error("engram_admission_prepared_run_not_active");
    });

    const queuedTurn = vi.fn(async () => ({ runId: "health-follow-up" }));
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: queuedTurn,
    });

    service.start();
    await service.deliver({
      ...healthDelivery(health),
      steerRetry: { attempts: 50, delayMs: 100 },
    });
    await service.waitForIdle();
    service.stop();

    // One refusal, one throw, done -- plus the FIFO path's own single attempt.
    // Not fifty-one.
    expect(mocks.steerSystemEntryIntoActiveRun).toHaveBeenCalledTimes(3);
    expect(queuedTurn).toHaveBeenCalledOnce();
  });

  it("makes a repeat delivery of the same check a no-op", async () => {
    const db = createDb();
    const health = prepareRunningHealthCheck(db);
    mocks.loadSessionEntry.mockReturnValue({
      cfg: { agents: { list: [{ id: "engram" }] } },
      entry: { sessionId: "engram-duplicate-session" },
      canonicalKey: health.sessionKey,
      storePath: "missing-sessions.db",
    });
    // Never accepted, so the row stays queued and a second delivery has
    // something to collide with -- the case the coordinator re-delivery hits
    // every time it rolls the deadline forward.
    mocks.steerSystemEntryIntoActiveRun.mockReturnValue(false);

    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: vi.fn(async () => ({ runId: "health-follow-up" })),
    });

    service.start();
    const first = await service.deliver({
      ...healthDelivery(health),
      steerRetry: { attempts: 20, delayMs: 1_000 },
    });
    // A fresh capability per attempt, exactly as the coordinator mints one
    // every time it rolls the deadline forward: an admission is single-use.
    const second = await service.deliver({
      ...healthDelivery(health),
      engramAdmission: freshHealthAdmission(db, health),
      steerRetry: { attempts: 20, delayMs: 1_000 },
    });
    service.stop();
    await service.waitForIdle();

    expect(first.status).toBe("queued");
    expect(second.status).toBe("duplicate");
    expect(second.deliveryId).toBe(first.deliveryId);
    const rows = db
      .prepare("SELECT COUNT(*) AS n FROM session_input_queue WHERE idempotency_key = ?")
      .get(health.idempotencyKey) as { n: number };
    expect(rows.n).toBe(1);
  });

  it("keeps a dropped health check's failure notice inside the sleep session", async () => {
    const db = createDb();
    const health = prepareRunningHealthCheck(db);
    mocks.loadSessionEntry.mockReturnValue({
      cfg: { agents: { list: [{ id: "engram" }] } },
      entry: { sessionId: "engram-dead-letter-session" },
      canonicalKey: health.sessionKey,
      storePath: "missing-sessions.db",
    });
    mocks.steerSystemEntryIntoActiveRun.mockReturnValue(false);

    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: vi.fn(async () => ({ runId: "health-follow-up" })),
    });

    const receipt = await service.deliver({
      ...healthDelivery(health),
      steerRetry: { attempts: 1, delayMs: 100 },
    });
    // Dropping `consumeOnClaim` puts this input into the retry/dead-letter
    // machinery for the first time. Exhaust its attempts so the notice is
    // actually written, and check where it lands.
    db.prepare("UPDATE session_input_queue SET attempts = ? WHERE delivery_id = ?").run(
      OUTAGE_MAX_ATTEMPTS,
      receipt.deliveryId,
    );

    service.start();
    await service.drainNow();
    await service.waitForIdle();
    service.stop();

    expect(mocks.appendSystemEntryInSessionLane).toHaveBeenCalled();
    for (const call of mocks.appendSystemEntryInSessionLane.mock.calls) {
      // The Engram sleep transcript, never a chat the operator is reading.
      expect(call[0].sessionKey).toBe(health.sessionKey);
    }
  });
});

describe("Engram health-check steer diagnostics (old tracker #627)", () => {
  it("logs at info, with the reason and the queue id, when the run refuses the steer", async () => {
    const db = createDb();
    const health = prepareRunningHealthCheck(db);
    mocks.loadSessionEntry.mockReturnValue({
      cfg: { agents: { list: [{ id: "engram" }] } },
      entry: { sessionId: "engram-refused-session" },
      canonicalKey: health.sessionKey,
      storePath: "missing-sessions.db",
    });
    // The real gate reports its reason through onRejected; the mocked steer
    // stands in for `steerEmbeddedPiMessages` refusing with not_streaming.
    mocks.steerSystemEntryIntoActiveRun.mockImplementation((_sessionId, _entry, opts) => {
      (opts as { onRejected?: (reason: string) => void } | undefined)?.onRejected?.("not_streaming");
      return false;
    });

    const info = vi.fn();
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn(), info },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: vi.fn(async () => ({ runId: "health-follow-up" })),
    });

    service.start();
    await service.deliver({
      sessionKey: health.sessionKey,
      idempotencyKey: health.idempotencyKey,
      steerMode: "interrupt",
      steerRetry: { attempts: 1, delayMs: 100 },
      engramAdmission: health.capability,
      input: {
        kind: "system",
        type: "system-notice",
        text: "Gateway health check",
        data: { kind: "engram-health-check" },
        suppressAssistantDisplay: true,
      },
    });
    await service.waitForIdle();
    service.stop();

    const line = info.mock.calls
      .map((call) => String(call[0]))
      .find((text) => text.includes("engram health check declined to steer"));
    expect(line).toBeDefined();
    expect(line).toContain("reason=not_streaming");
    expect(line).toContain(`queueId=${health.marked.id}`);
  });
});
