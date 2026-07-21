import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrateEasyDb } from "../easy-db/schema.js";
import { requireNodeSqlite } from "../memory/sqlite.js";
import {
  assertEngramExecutionAdmission,
  createEngramHealthAdmission,
  createEngramLaunchAdmission,
  ENGRAM_ADMISSION_REQUIRED_ERROR,
  preflightEngramRunAdmission,
  reserveEngramHealthAdmission,
  withEngramRunAdmission,
} from "./admission.js";
import {
  claimNextEngram,
  enqueueEngram,
  importLegacyEngramSettings,
  markEngramHealthCheckSent,
  markEngramRunning,
  prepareEngramLaunch,
} from "./store.js";

const BASE_TIME = Date.parse("2026-07-21T12:00:00.000Z");
const openDatabases: DatabaseSync[] = [];

function createDb(): DatabaseSync {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migrateEasyDb(db);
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
  openDatabases.push(db);
  return db;
}

function prepareLaunch(db: DatabaseSync) {
  const owner = "coordinator:test";
  const queued = enqueueEngram(
    { slug: "test-memory", triggerKind: "automatic", reason: "files", priority: 1 },
    db,
  );
  const claimed = claimNextEngram(2, owner, 5 * 60_000, BASE_TIME, db);
  if (!claimed) throw new Error("test claim failed");
  const sessionKey = `agent:engram:sleep:test-memory:${queued.id}`;
  const expiresAt = BASE_TIME + 5 * 60_000;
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
      leaseExpiresAt: expiresAt,
    },
    db,
  );
  return { owner, queued, sessionKey, expiresAt };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME);
});

afterEach(() => {
  for (const db of openDatabases.splice(0)) db.close();
  vi.useRealTimers();
});

describe("Engram coordinator admission", () => {
  it("admits one exact prepared launch and keeps its embedded fallback attempts in scope", async () => {
    const db = createDb();
    const prepared = prepareLaunch(db);
    const capability = createEngramLaunchAdmission(
      {
        queueId: prepared.queued.id,
        sessionKey: prepared.sessionKey,
        leaseOwner: prepared.owner,
        expiresAt: prepared.expiresAt,
      },
      db,
    );

    await expect(
      withEngramRunAdmission(
        {
          agentId: "engram",
          sessionKey: prepared.sessionKey,
          capability,
        },
        async () => {
          assertEngramExecutionAdmission({
            agentId: "engram",
            sessionKey: prepared.sessionKey,
          });
          assertEngramExecutionAdmission({
            agentId: "engram",
            sessionKey: prepared.sessionKey,
          });
          return "admitted";
        },
      ),
    ).resolves.toBe("admitted");

    await expect(
      withEngramRunAdmission(
        { agentId: "engram", sessionKey: prepared.sessionKey, capability },
        async () => "reused",
      ),
    ).rejects.toThrow(ENGRAM_ADMISSION_REQUIRED_ERROR);
  });

  it("rejects absent, forged, mismatched and serialised launch authority", () => {
    const db = createDb();
    const prepared = prepareLaunch(db);
    const capability = createEngramLaunchAdmission(
      {
        queueId: prepared.queued.id,
        sessionKey: prepared.sessionKey,
        leaseOwner: prepared.owner,
        expiresAt: prepared.expiresAt,
      },
      db,
    );

    expect(() =>
      preflightEngramRunAdmission({
        agentId: "engram",
        sessionKey: prepared.sessionKey,
      }),
    ).toThrow(ENGRAM_ADMISSION_REQUIRED_ERROR);
    expect(() =>
      preflightEngramRunAdmission({
        agentId: "engram",
        sessionKey: prepared.sessionKey,
        capability: {},
      }),
    ).toThrow(ENGRAM_ADMISSION_REQUIRED_ERROR);
    expect(() =>
      preflightEngramRunAdmission({
        agentId: "engram",
        sessionKey: `${prepared.sessionKey}:other`,
        capability,
      }),
    ).toThrow(ENGRAM_ADMISSION_REQUIRED_ERROR);
    expect(() => JSON.stringify({ capability })).toThrow("engram_admission_is_not_serializable");
    expect(() =>
      reserveEngramHealthAdmission({
        agentId: "engram",
        sessionKey: prepared.sessionKey,
        idempotencyKey: "engram-health:wrong-kind",
        capability,
      }),
    ).toThrow(ENGRAM_ADMISSION_REQUIRED_ERROR);
  });

  it("requires a separately reserved capability for an idle health follow-up", async () => {
    const db = createDb();
    const prepared = prepareLaunch(db);
    markEngramRunning(
      {
        queueId: prepared.queued.id,
        runId: prepared.queued.id,
        agentRunId: "agent-run:test",
        leaseOwner: prepared.owner,
      },
      db,
    );
    const marked = markEngramHealthCheckSent(
      { queueId: prepared.queued.id, leaseOwner: prepared.owner, now: BASE_TIME + 10 * 60_000 },
      db,
    );
    const idempotencyKey = `engram-health:${marked.id}:${marked.healthCheckDeadline}`;
    const capability = createEngramHealthAdmission(
      {
        queueId: marked.id,
        sessionKey: prepared.sessionKey,
        leaseOwner: prepared.owner,
        healthCheckDeadline: marked.healthCheckDeadline!,
        idempotencyKey,
      },
      db,
    );

    await expect(
      withEngramRunAdmission(
        { agentId: "engram", sessionKey: prepared.sessionKey, capability },
        async () => "unreserved",
      ),
    ).rejects.toThrow(ENGRAM_ADMISSION_REQUIRED_ERROR);

    const reserved = createEngramHealthAdmission(
      {
        queueId: marked.id,
        sessionKey: prepared.sessionKey,
        leaseOwner: prepared.owner,
        healthCheckDeadline: marked.healthCheckDeadline!,
        idempotencyKey,
      },
      db,
    );
    expect(() =>
      reserveEngramHealthAdmission({
        agentId: "engram",
        sessionKey: prepared.sessionKey,
        idempotencyKey: "wrong",
        capability: reserved,
      }),
    ).toThrow(ENGRAM_ADMISSION_REQUIRED_ERROR);
    reserveEngramHealthAdmission({
      agentId: "engram",
      sessionKey: prepared.sessionKey,
      idempotencyKey,
      capability: reserved,
    });

    await expect(
      withEngramRunAdmission(
        { agentId: "engram", sessionKey: prepared.sessionKey, capability: reserved },
        async () => {
          assertEngramExecutionAdmission({
            agentId: "engram",
            sessionKey: prepared.sessionKey,
          });
          return "health-admitted";
        },
      ),
    ).resolves.toBe("health-admitted");
  });
});
