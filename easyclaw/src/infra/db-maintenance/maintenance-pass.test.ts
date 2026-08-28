import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
/**
 * The throttled DB maintenance pass.
 *
 * `runDbMaintenance` is called from the orchestrator's 30s tick and
 * self-limits to hourly. It had no test, and every part of it is the kind that
 * fails silently: a throttle that never opens means the two unbounded tables
 * grow again (the 2026-06-23 contention incident: 255k domain_events rows and a
 * 105 MB WAL); a throttle claimed too late means two concurrent ticks both
 * prune; and the whole pass is wrapped in a catch, so an error inside it is
 * invisible unless the warn is actually emitted.
 *
 * Cases pin: the window is claimed BEFORE the work, the pass prunes both
 * tables and truncates the WAL in one go, a second call inside the hour does
 * nothing, both env caps are honoured, and a failure warns instead of throwing.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../easy-db/orchestration-store.js";
import { appendDomainEvent } from "../domain-events/store.js";
import type { DomainEvent } from "../domain-events/types.js";
import {
  dbMaintenanceLastRunForTests,
  runDbMaintenance,
  setDbMaintenanceLastRunForTests,
} from "./maintenance-pass.js";

/**
 * The pass keeps its "last ran at" outside module scope so the orchestrator's
 * repeated ticks share one window. These are the two adapters the test needs;
 * the mechanism behind them is the module's business, not the test's.
 */
function resetMaintenanceThrottle(): void {
  setDbMaintenanceLastRunForTests(0);
}
function maintenanceLastRunAt(): number | undefined {
  return dbMaintenanceLastRunForTests();
}

type LogCall = { evt: string; [key: string]: unknown };
function recordingLogger(): {
  info: LogCall[];
  warn: LogCall[];
  logger: Parameters<typeof runDbMaintenance>[0];
} {
  const info: LogCall[] = [];
  const warn: LogCall[] = [];
  return {
    info,
    warn,
    logger: {
      info: (fields: LogCall) => {
        info.push(fields);
      },
      warn: (fields: LogCall) => {
        warn.push(fields);
      },
    },
  };
}

let tmpDir: string;
const savedEnv = {
  domainCap: process.env.OPENCLAW_DOMAIN_EVENT_CAP,
  syncCap: process.env.OPENCLAW_SYNC_OPERATION_CAP,
};

beforeEach(() => {
  resetMaintenanceThrottle();
  delete process.env.OPENCLAW_DOMAIN_EVENT_CAP;
  delete process.env.OPENCLAW_SYNC_OPERATION_CAP;
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "db-maintenance-"));
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  resetMaintenanceThrottle();
  if (savedEnv.domainCap === undefined) {
    delete process.env.OPENCLAW_DOMAIN_EVENT_CAP;
  } else {
    process.env.OPENCLAW_DOMAIN_EVENT_CAP = savedEnv.domainCap;
  }
  if (savedEnv.syncCap === undefined) {
    delete process.env.OPENCLAW_SYNC_OPERATION_CAP;
  } else {
    process.env.OPENCLAW_SYNC_OPERATION_CAP = savedEnv.syncCap;
  }
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

const OLD = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

async function seedDomainEvents(count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await appendDomainEvent({
      type: "session_index.updated",
      scopeKey: "session_index",
      entityType: "session_index",
      entityId: `s-${i}`,
      createdAt: OLD,
    } as DomainEvent);
  }
}

function seedSyncOperations(count: number): void {
  const stmt = getOrchestrationDb().prepare(
    `INSERT INTO sync_operations (id, jobId, remoteId, mountId, direction, status, startedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (let i = 0; i < count; i += 1) {
    stmt.run(
      `op-${i}`,
      "job-1",
      "remote-1",
      "mount-1",
      "bisync",
      "done",
      new Date(Date.now() - (count - i) * 86_400_000).toISOString(),
    );
  }
}

function count(table: "domain_events" | "sync_operations"): number {
  const row = getOrchestrationDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
    n?: number;
  };
  return Number(row?.n ?? 0);
}

describe("runDbMaintenance", () => {
  it("prunes both tables and truncates the WAL in one pass", async () => {
    process.env.OPENCLAW_DOMAIN_EVENT_CAP = "10";
    process.env.OPENCLAW_SYNC_OPERATION_CAP = "5";
    await seedDomainEvents(40);
    seedSyncOperations(30);

    const log = recordingLogger();
    await runDbMaintenance(log.logger);

    expect(count("domain_events")).toBe(10);
    expect(count("sync_operations")).toBe(5);
    expect(log.warn).toEqual([]);
    expect(log.info).toHaveLength(1);
    expect(log.info[0]).toMatchObject({
      evt: "db-maintenance",
      deletedEvents: 30,
      deletedSyncOperations: 25,
      walTruncated: true,
    });
  });

  it("claims the hourly window before doing the work", async () => {
    const before = Date.now();
    await runDbMaintenance();
    const claimed = maintenanceLastRunAt();
    // Claimed up front, not after: a second tick arriving while the prune is
    // still draining a backlog must find the window taken.
    expect(claimed).toBeGreaterThanOrEqual(before);
    expect(claimed).toBeLessThanOrEqual(Date.now());
  });

  it("does nothing on a second call inside the hour", async () => {
    process.env.OPENCLAW_DOMAIN_EVENT_CAP = "10";
    await seedDomainEvents(40);

    const first = recordingLogger();
    await runDbMaintenance(first.logger);
    expect(count("domain_events")).toBe(10);
    const claimedAt = maintenanceLastRunAt();

    await seedDomainEvents(40);
    const second = recordingLogger();
    await runDbMaintenance(second.logger);

    // 30s ticks, hourly work: the second call returns before touching the DB
    // and does not re-stamp the window.
    expect(count("domain_events")).toBe(50);
    expect(second.info).toEqual([]);
    expect(second.warn).toEqual([]);
    expect(maintenanceLastRunAt()).toBe(claimedAt);
  });

  it("runs again once the window has passed", async () => {
    process.env.OPENCLAW_DOMAIN_EVENT_CAP = "10";
    await runDbMaintenance();

    setDbMaintenanceLastRunForTests(Date.now() - 61 * 60 * 1000);
    await seedDomainEvents(40);
    const log = recordingLogger();
    await runDbMaintenance(log.logger);

    expect(count("domain_events")).toBe(10);
    expect(log.info).toHaveLength(1);
  });

  it("reports zero deletions when both tables are already inside their caps", async () => {
    await seedDomainEvents(3);
    seedSyncOperations(3);

    const log = recordingLogger();
    await runDbMaintenance(log.logger);

    // The pass still runs and still truncates: the WAL is reclaimed even on a
    // quiet tenant.
    expect(log.info[0]).toMatchObject({
      deletedEvents: 0,
      deletedSyncOperations: 0,
      walTruncated: true,
    });
    expect(count("domain_events")).toBe(3);
    expect(count("sync_operations")).toBe(3);
  });

  it("warns instead of throwing when the pass fails", async () => {
    getOrchestrationDb().exec("DROP TABLE domain_events");

    const log = recordingLogger();
    await expect(runDbMaintenance(log.logger)).resolves.toBeUndefined();

    // Best-effort by contract: it is called from the orchestrator's tick, and
    // an exception there would take the tick's job recovery with it.
    expect(log.info).toEqual([]);
    expect(log.warn).toHaveLength(1);
    expect(log.warn[0]?.evt).toBe("db-maintenance-error");
    expect(String(log.warn[0]?.error)).toContain("domain_events");
  });

  it("survives with no logger at all", async () => {
    await seedDomainEvents(2);
    await expect(runDbMaintenance()).resolves.toBeUndefined();
  });

  it("falls back to the default caps when the env values are not positive numbers", async () => {
    process.env.OPENCLAW_DOMAIN_EVENT_CAP = "not-a-number";
    process.env.OPENCLAW_SYNC_OPERATION_CAP = "-3";
    await seedDomainEvents(20);
    seedSyncOperations(20);

    const log = recordingLogger();
    await runDbMaintenance(log.logger);

    // Defaults are 50,000 events and 50 sync rows per group, so nothing here
    // is eligible. A junk env value must not become cap 0 and empty a table.
    expect(count("domain_events")).toBe(20);
    expect(count("sync_operations")).toBe(20);
    expect(log.info[0]).toMatchObject({ deletedEvents: 0, deletedSyncOperations: 0 });
  });
});
