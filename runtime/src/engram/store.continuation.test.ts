import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import {
  adoptEngramContinuationRun,
  claimNextEngram,
  enqueueEngram,
  getEngramRun,
  importLegacyEngramSettings,
  markEngramRunning,
  prepareEngramLaunch,
} from "./store.js";

const openDatabases: DatabaseSync[] = [];
const NOW = Date.parse("2026-07-22T12:00:00.000Z");

function createDb(): DatabaseSync {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  openDatabases.push(db);
  return db;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
  vi.useRealTimers();
});

describe("Engram continuation run adoption", () => {
  it("moves the live queue and run to the resumed agent run atomically", () => {
    const db = createDb();
    importLegacyEngramSettings(
      [
        {
          slug: "memory-one",
          title: "Memory one",
          sleepEnabled: true,
          thresholdFiles: 10,
          thresholdMinutes: 60,
        },
      ],
      db,
    );
    const queued = enqueueEngram({ slug: "memory-one", triggerKind: "automatic", reason: "files", priority: 1 }, db);
    const claimed = claimNextEngram(1, "coordinator", 60_000, NOW, db);
    expect(claimed?.id).toBe(queued.id);
    prepareEngramLaunch(
      {
        queueId: queued.id,
        leaseOwner: "coordinator",
        sessionKey: "agent:engram:sleep:memory-one",
        targetBinding: {
          memoryId: "memory:one",
          bindingVersion: 1,
          rootFingerprint: "root:one",
          workspaceId: "workspace:one",
          basePath: null,
          foldSourceId: "fold:one",
          foldProjectSlug: "memory-one",
          foldProjectId: "fold-project:one",
          foldEndpointUrl: null,
          layout: "two-zone",
          indexedRoot: "memory",
          excludedRoots: [],
          zones: [{ path: "inbox", policy: "curated" }],
        },
        pendingSnapshot: ["inbox/large.txt"],
        leaseExpiresAt: NOW + 60_000,
      },
      db,
    );
    markEngramRunning(
      {
        queueId: queued.id,
        runId: queued.id,
        agentRunId: "agent-run:initial",
        leaseOwner: "coordinator",
      },
      db,
    );

    const adopted = adoptEngramContinuationRun(
      {
        queueId: queued.id,
        sessionKey: "agent:engram:sleep:memory-one",
        previousAgentRunId: "agent-run:initial",
        agentRunId: "agent-run:continued",
        leaseOwner: "coordinator",
        now: NOW + 1,
      },
      db,
    );

    expect(adopted.agentRunId).toBe("agent-run:continued");
    expect(getEngramRun(queued.id, db)?.agentRunId).toBe("agent-run:continued");
  });
});
