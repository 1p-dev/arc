import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { migrateEasyDb } from "../../easy-db/schema.js";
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
} from "../../engram/store.js";
import { requireNodeSqlite } from "../../memory/sqlite.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import { createSessionInputQueueStore } from "./store.js";

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn(),
  steerSystemEntryIntoActiveRun: vi.fn(() => false),
  steerIntoActiveRun: vi.fn(() => false),
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true })),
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
  migrateEasyDb(db);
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
  const queued = enqueueEngram(
    { slug: "test-memory", triggerKind: "automatic", reason: "files", priority: 1 },
    db,
  );
  const claimNow = now + 1_000;
  const claimed = claimNextEngram(2, owner, 5 * 60_000, claimNow, db);
  if (!claimed) throw new Error("test claim failed");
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
  const marked = markEngramHealthCheckSent(
    { queueId: queued.id, leaseOwner: owner, now: claimNow + 10 * 60_000 },
    db,
  );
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
  for (const db of openDatabases.splice(0)) db.close();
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
    expect(mocks.adoptSessionInputRun).toHaveBeenCalledWith(
      active.sessionKey,
      "summary-continuation",
    );
  });
});
