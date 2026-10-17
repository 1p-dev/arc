import * as nodeCrypto from "node:crypto";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
/**
 * The throttled DB maintenance pass.
 *
 * `runDbMaintenance` runs as its own hourly job on the gateway's maintenance
 * scheduler and self-limits to hourly. It had no test, and every part of it is the kind that
 * fails silently: a throttle that never opens means the two unbounded tables
 * grow again (the 2026-06-23 contention incident: 255k domain_events rows and a
 * 105 MB WAL); a throttle claimed too late means two concurrent ticks both
 * prune; and the whole pass is wrapped in a catch, so an error inside it is
 * invisible unless the warn is actually emitted.
 *
 * Cases pin: the window is claimed BEFORE the work, the pass prunes both
 * orchestration tables and truncates the WAL in one go, a second call inside
 * the hour does nothing, both env caps are honoured, and a failure warns
 * instead of throwing.
 *
 * And the A2A half, which is here rather than beside the store on purpose. Its
 * two prune functions had no production caller at all -- the test that claimed
 * to prove pruning performed the prune itself -- so a case that calls
 * `pruneExpiredA2aPairingRequests` proves nothing about a running instance.
 * This calls `runDbMaintenance`, which is what the hourly job calls.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  listA2aContextsWithPullOwed,
  markA2aContextPullOwed,
  openA2aContext,
  readA2aContextCarriedMark,
  recordA2aContextCarriedMark,
} from "../../a2a/store/contexts.js";
import { createA2aPairingRequest } from "../../a2a/store/pairing-requests.js";
import { listA2aPeers, upsertA2aPeer } from "../../a2a/store/peers.js";
import { A2A_OUTGOING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { appendDomainEvent } from "../domain-events/store.js";
import type { DomainEvent } from "../domain-events/types.js";
import {
  DB_MAINTENANCE_INTERVAL_MS,
  dbMaintenanceDueInMs,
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
  domainCap: process.env.PLAYER_ONE_DOMAIN_EVENT_CAP,
  syncCap: process.env.PLAYER_ONE_SYNC_OPERATION_CAP,
};

beforeEach(() => {
  resetMaintenanceThrottle();
  delete process.env.PLAYER_ONE_DOMAIN_EVENT_CAP;
  delete process.env.PLAYER_ONE_SYNC_OPERATION_CAP;
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "db-maintenance-"));
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
  // The pass touches `1p.db` too now. Redirected here or these cases would
  // sweep the developer's real state directory.
  setPlayerOneDbPathForTests(nodePath.join(tmpDir, "1p.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  resetMaintenanceThrottle();
  if (savedEnv.domainCap === undefined) {
    delete process.env.PLAYER_ONE_DOMAIN_EVENT_CAP;
  } else {
    process.env.PLAYER_ONE_DOMAIN_EVENT_CAP = savedEnv.domainCap;
  }
  if (savedEnv.syncCap === undefined) {
    delete process.env.PLAYER_ONE_SYNC_OPERATION_CAP;
  } else {
    process.env.PLAYER_ONE_SYNC_OPERATION_CAP = savedEnv.syncCap;
  }
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

const OLD = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

/** A stranger's Ed25519 public key, exactly as the pairing route records one. */
const A2A_PROBE_PUBLIC_KEY = Buffer.from(
  nodeCrypto.generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }),
)
  .subarray(-32)
  .toString("base64url");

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
  return row?.n ?? 0;
}

describe("runDbMaintenance", () => {
  it("prunes both tables and truncates the WAL in one pass", async () => {
    process.env.PLAYER_ONE_DOMAIN_EVENT_CAP = "10";
    process.env.PLAYER_ONE_SYNC_OPERATION_CAP = "5";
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

  /**
   * The A2A pairing leftovers, through the caller a running instance has.
   *
   * The row an unauthenticated probe can make this instance write is a peer row
   * plus a pairing request, and until this pass called the prune nothing ever
   * removed either: the request expired as a read-time filter and the peer row
   * stayed for good. Seeded expired, swept by the pass, gone.
   */
  it("reclaims expired A2A pairing requests and the peer rows they stranded", async () => {
    const prober = await upsertA2aPeer({ publicKey: A2A_PROBE_PUBLIC_KEY });
    await createA2aPairingRequest({
      direction: A2A_OUTGOING_GRANT_DIRECTION,
      granteePeerId: prober.peerId,
      publicationId: "publication-nobody-approved",
      expiresAtMs: Date.now() - 1,
    });
    expect(listA2aPeers()).toHaveLength(1);

    const log = recordingLogger();
    await runDbMaintenance(log.logger);

    // The request goes, and the peer row goes with it: nothing references it,
    // nobody approved it, and it is not us.
    expect(listA2aPeers()).toEqual([]);
    expect(log.warn).toEqual([]);
    expect(log.info[0]).toMatchObject({ deletedPairingRequests: 1, deletedPairingPeers: 1 });
  });

  it("leaves a live pairing request and its peer alone", async () => {
    const asking = await upsertA2aPeer({ publicKey: A2A_PROBE_PUBLIC_KEY });
    await createA2aPairingRequest({
      direction: A2A_OUTGOING_GRANT_DIRECTION,
      granteePeerId: asking.peerId,
      publicationId: "publication-still-waiting",
      expiresAtMs: Date.now() + 600_000,
    });

    const log = recordingLogger();
    await runDbMaintenance(log.logger);

    // A person may be reading the code out right now. The sweep is for what
    // expired, not for what is in progress.
    expect(listA2aPeers()).toHaveLength(1);
    expect(log.info[0]).toMatchObject({ deletedPairingRequests: 0, deletedPairingPeers: 0 });
  });

  /**
   * A late send's marks, which the operator approved on the condition that
   * they are cleaned up and never gather: the pass is what does it, so the
   * pass is what is called here, not the prune.
   */
  it("empties a late send's marks that have not moved for a week, and leaves a fresh one", async () => {
    const open = (grantId: string, role: "client" | "server") =>
      openA2aContext({
        grantId,
        role,
        peerContextId: "ctx-1",
        localSessionKey: `agent:general:${grantId}`,
        localAgentId: "general",
        returnRoute: { delivery: { deliver: false } },
      });
    const quiet = await open("grant-quiet", "client");
    const fresh = await open("grant-fresh", "server");
    await markA2aContextPullOwed({ contextKey: quiet.contextKey, now: () => Date.now() - 8 * 24 * 60 * 60 * 1000 });
    await recordA2aContextCarriedMark({ contextKey: fresh.contextKey, entryId: "entry-1" });

    const log = recordingLogger();
    await runDbMaintenance(log.logger);

    expect(listA2aContextsWithPullOwed()).toEqual([]);
    expect(readA2aContextCarriedMark(fresh.contextKey)).toBe("entry-1");
    expect(log.warn).toEqual([]);
    expect(log.info[0]).toMatchObject({ clearedLateSendMarks: 1 });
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
    process.env.PLAYER_ONE_DOMAIN_EVENT_CAP = "10";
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

  // Background Tasks' Run now (#69): the operator was told it would run, so a
  // forced pass does the work inside the hour, and the hour starts from it.
  it("runs a forced pass inside the hour, and starts the hour again from it", async () => {
    process.env.PLAYER_ONE_DOMAIN_EVENT_CAP = "10";
    await seedDomainEvents(40);
    // Half an hour into the window: the scheduled pass skips.
    setDbMaintenanceLastRunForTests(Date.now() - 30 * 60_000);
    await runDbMaintenance(recordingLogger().logger);
    expect(count("domain_events")).toBe(40);

    const forced = recordingLogger();
    await runDbMaintenance(forced.logger, { force: true });

    expect(count("domain_events")).toBe(10);
    expect(forced.info).toEqual([expect.objectContaining({ evt: "db-maintenance", walTruncated: true })]);
    // A full hour from now, not the half hour that was left.
    expect(dbMaintenanceDueInMs()).toBeGreaterThan(DB_MAINTENANCE_INTERVAL_MS - 60_000);
  });

  it("runs again once the window has passed", async () => {
    process.env.PLAYER_ONE_DOMAIN_EVENT_CAP = "10";
    await runDbMaintenance();

    setDbMaintenanceLastRunForTests(Date.now() - 61 * 60 * 1000);
    await seedDomainEvents(40);
    const log = recordingLogger();
    await runDbMaintenance(log.logger);

    expect(count("domain_events")).toBe(10);
    expect(log.info).toHaveLength(1);
  });

  // The hourly job is timed on the monotonic clock and the window on the wall
  // clock. A wall clock a few milliseconds slow puts each run just inside the
  // hour, and without the slack every other run would be skipped.
  it("runs when the hourly job lands a little inside the hour by the wall clock, and not a few minutes inside", async () => {
    process.env.PLAYER_ONE_DOMAIN_EVENT_CAP = "10";
    setDbMaintenanceLastRunForTests(Date.now() - (DB_MAINTENANCE_INTERVAL_MS - 3 * 60_000));
    await seedDomainEvents(40);
    const early = recordingLogger();
    await runDbMaintenance(early.logger);
    expect(early.info).toEqual([]);
    expect(count("domain_events")).toBe(40);

    setDbMaintenanceLastRunForTests(Date.now() - (DB_MAINTENANCE_INTERVAL_MS - 50));
    const onTime = recordingLogger();
    await runDbMaintenance(onTime.logger);
    expect(onTime.info).toHaveLength(1);
    expect(count("domain_events")).toBe(10);
  });

  it("says how long until the hour since the last pass is up, for the job's first run", () => {
    const now = Date.now();
    // A fresh process: due now, so the job's first run is at its own initial delay.
    setDbMaintenanceLastRunForTests(0);
    expect(dbMaintenanceDueInMs(now)).toBe(0);
    // Restarted in process twenty minutes after the last pass: the rest of the hour.
    setDbMaintenanceLastRunForTests(now - 20 * 60_000);
    expect(dbMaintenanceDueInMs(now)).toBe(40 * 60_000);
    // A wall clock stepped back past the last pass waits an hour at most.
    setDbMaintenanceLastRunForTests(now + 5 * DB_MAINTENANCE_INTERVAL_MS);
    expect(dbMaintenanceDueInMs(now)).toBe(DB_MAINTENANCE_INTERVAL_MS);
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

  it("throws the failure on when the pass fails, for its job to log and count", async () => {
    getOrchestrationDb().exec("DROP TABLE domain_events");

    const log = recordingLogger();
    // The pass is a job of its own on the maintenance scheduler, so a throw
    // costs only its own run. The scheduler counts it for Background Tasks
    // (#69), which showed a caught failure as OK, and the job's onError logs it.
    await expect(runDbMaintenance(log.logger)).rejects.toThrow(/domain_events/);

    expect(log.info).toEqual([]);
    expect(log.warn).toEqual([]);
  });

  it("survives with no logger at all", async () => {
    await seedDomainEvents(2);
    await expect(runDbMaintenance()).resolves.toBeUndefined();
  });

  it("falls back to the default caps when the env values are not positive numbers", async () => {
    process.env.PLAYER_ONE_DOMAIN_EVENT_CAP = "not-a-number";
    process.env.PLAYER_ONE_SYNC_OPERATION_CAP = "-3";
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
