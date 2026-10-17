// Characterisation pins for the backup export TTL cleaner (chunk 21).
//
// `backup/ttl-cleaner.ts` is 63 lines with no test of its own, and it is the
// only thing that deletes export archives from disk. Getting it wrong either
// leaves multi-gigabyte archives on a tenant's disk for ever or deletes an
// export that has not expired. Pinned against the plugin implementation where
// it sits so the same cases hold after the move.
//
// Its cadence is the gateway's maintenance scheduler's (#13): the last cases
// start one, as the gateway does, and the sweep cases run one pass directly.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb, orchestrationDataDir as dataDir, getOrchestrationDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import { listAudit } from "../../runtime/src/backup/audit.js";
import {
  addExportPart,
  createExport,
  getExport,
  listExportParts,
  markExportExpired,
  markExportReady,
  setExportNotes,
  type ExportRecord,
} from "../../runtime/src/backup/registry.js";
import type { ExportFlags } from "../../runtime/src/backup/manifest.js";
import {
  runBackupTtlCleanerOnceForTests,
  startBackupTtlCleaner,
  stopBackupTtlCleaner,
} from "../../runtime/src/backup/ttl-cleaner.js";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  startMaintenanceScheduler,
} from "../../runtime/src/gateway/maintenance-scheduler.js";
import { __resetPeriodicTasksForTest } from "../../runtime/src/infra/periodic-tasks.js";
import { beginPreparedSet, discardPreparedSet } from "../../runtime/src/backup/prepared-set.js";

let tmpDir: string;
/** The gateway's maintenance scheduler, for the cases that need the cleaner's cadence. */
let gateway: MaintenanceScheduler | null = null;

function startGatewayScheduler(): MaintenanceScheduler {
  gateway = startMaintenanceScheduler({
    jobs: [],
    acceptRegistrations: true,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  return gateway;
}

const FLAGS: ExportFlags = {
  includeDependencies: true,
  includeWorkspaceFiles: false,
  includeSecrets: false,
};

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "backup-ttl-"));
  // Nested so dataDir() (the db file's parent) is a clean root we own.
  setDbPathForTests(nodePath.join(tmpDir, "nested", "test.db"));
});

afterEach(() => {
  stopBackupTtlCleaner();
  void gateway?.stop({ timeoutMs: 0 });
  gateway = null;
  __resetMaintenanceRegistrationsForTest();
  __resetPeriodicTasksForTest();
  vi.useRealTimers();
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

/** Create a ready export with one part file on disk. Returns its directory. */
function seedReadyExport(id: string, ttlExpiresAt: number): string {
  createExport({
    id,
    createdBy: "operator-1",
    selection: {},
    scope: { kind: "global" },
    flags: FLAGS,
  });
  const outDir = nodePath.join(dataDir(), "backups", "exports", id);
  nodeFs.mkdirSync(outDir, { recursive: true });
  const partPath = nodePath.join(outDir, `${id}-part1.zip`);
  nodeFs.writeFileSync(partPath, Buffer.alloc(64, 7));
  addExportPart({
    exportId: id,
    partNumber: 1,
    filename: `${id}-part1.zip`,
    sha256: "deadbeef",
    bytes: 64,
    serveToken: `token-${id}`,
  });
  markExportReady(id, 1, 64, ttlExpiresAt);
  return outDir;
}

/** Run one sweep: the pass the cleaner's job runs. */
async function sweepOnce(): Promise<void> {
  await runBackupTtlCleanerOnceForTests();
}

describe("backup TTL cleaner", () => {
  it("deletes the part files of an expired export and marks it expired", async () => {
    const outDir = seedReadyExport("exp-old", Date.now() - 1000);
    expect(nodeFs.existsSync(outDir)).toBe(true);

    await sweepOnce();

    expect(nodeFs.existsSync(outDir)).toBe(false);
    expect(getExport("exp-old")?.status).toBe("expired");
  });

  it("keeps the registry and part rows after expiry, for the historical record", async () => {
    seedReadyExport("exp-old", Date.now() - 1000);

    await sweepOnce();

    const rec = getExport("exp-old") as ExportRecord;
    expect(rec).not.toBeNull();
    expect(rec.createdBy).toBe("operator-1");
    expect(rec.partCount).toBe(1);
    expect(rec.totalBytes).toBe(64);
    // The part row survives: the Backups UI still lists what the export held.
    expect(listExportParts("exp-old")).toHaveLength(1);
  });

  it("deletes an export's notes when it expires, and the notes of exports that expired before", async () => {
    const notes = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ kind: "tokenShape" as const, archivePath: `workspaces/w/files/${i}.md`, group: "workspaces/w" }));
    const count = (id: string) =>
      (getOrchestrationDb().prepare("SELECT count(*) AS n FROM backup_export_notes WHERE exportId = ?").get(id) as { n: number }).n;
    seedReadyExport("exp-old", Date.now() - 1000);
    seedReadyExport("exp-live", Date.now() + 60_000);
    seedReadyExport("exp-before", Date.now() + 60_000);
    for (const id of ["exp-old", "exp-live", "exp-before", "exp-gone"]) {
      setExportNotes(id, notes(30));
    }
    // Expired by a cleaner that left its notes behind, and an export whose row is gone.
    getOrchestrationDb().prepare("UPDATE backup_exports SET status = 'expired' WHERE id = ?").run("exp-before");
    expect(count("exp-before")).toBe(30);
    expect(count("exp-gone")).toBe(30);
    // Expiring an export deletes its notes there and then, sweep or not.
    seedReadyExport("exp-direct", Date.now() + 60_000);
    setExportNotes("exp-direct", notes(5));
    markExportExpired("exp-direct");
    expect(count("exp-direct")).toBe(0);

    await sweepOnce();

    expect(count("exp-old")).toBe(0);
    expect(count("exp-before")).toBe(0);
    expect(count("exp-gone")).toBe(0);
    // An export still on offer keeps every note: the check can see rows that stay.
    expect(count("exp-live")).toBe(30);
  });

  it("writes one export.expired audit entry naming the part count", async () => {
    seedReadyExport("exp-old", Date.now() - 1000);

    await sweepOnce();

    const entries = listAudit(100, 0, { action: "export.expired" });
    expect(entries).toHaveLength(1);
    expect(entries[0].actor).toBe("system");
    expect(entries[0].targetId).toBe("exp-old");
    expect(entries[0].details).toEqual({ partCount: 1 });
  });

  it("leaves an unexpired export's files, status and audit alone", async () => {
    const outDir = seedReadyExport("exp-live", Date.now() + 60_000);

    await sweepOnce();

    expect(nodeFs.existsSync(outDir)).toBe(true);
    expect(getExport("exp-live")?.status).toBe("ready");
    expect(listAudit(100, 0, { action: "export.expired" })).toHaveLength(0);
  });

  it("sweeps only the expired export when both kinds are present", async () => {
    const oldDir = seedReadyExport("exp-old", Date.now() - 1000);
    const liveDir = seedReadyExport("exp-live", Date.now() + 60_000);

    await sweepOnce();

    expect(nodeFs.existsSync(oldDir)).toBe(false);
    expect(nodeFs.existsSync(liveDir)).toBe(true);
    expect(getExport("exp-old")?.status).toBe("expired");
    expect(getExport("exp-live")?.status).toBe("ready");
  });

  it("leaves an export this process is still building alone", async () => {
    // A building export's directory is being written to.
    createExport({
      id: "exp-building",
      createdBy: "operator-1",
      selection: {},
      scope: { kind: "global" },
      flags: FLAGS,
    });
    beginPreparedSet({ exportId: "exp-building", mode: "wholeSet", encrypted: false });
    const outDir = nodePath.join(dataDir(), "backups", "exports", "exp-building");
    nodeFs.mkdirSync(outDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(outDir, "part1.zip"), "x");

    await sweepOnce();

    expect(nodeFs.existsSync(outDir)).toBe(true);
    expect(getExport("exp-building")?.status).toBe("building");
    discardPreparedSet("exp-building");
  });

  it("fails an export a restart cut off, and deletes its parts", async () => {
    // Still `building` with no run in this process: its writer died with the
    // old process, so the set can never complete. It used to stay `building`
    // for good, its parts on the volume.
    createExport({
      id: "exp-orphan",
      createdBy: "operator-1",
      selection: {},
      scope: { kind: "global" },
      flags: FLAGS,
    });
    const outDir = nodePath.join(dataDir(), "backups", "exports", "exp-orphan");
    nodeFs.mkdirSync(outDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(outDir, "part1.zip"), "x");

    await sweepOnce();

    expect(nodeFs.existsSync(outDir)).toBe(false);
    expect(getExport("exp-orphan")).toMatchObject({
      status: "failed",
      error: "the backup was interrupted by a restart before it finished",
      errorCode: "interrupted",
    });
    expect(listAudit(100, 0, { action: "export.failed" }).map((entry) => entry.targetId)).toEqual(["exp-orphan"]);
  });

  it("is idempotent across repeated starts: one job, one sweep of a given export", async () => {
    vi.useFakeTimers();
    const scheduler = startGatewayScheduler();
    seedReadyExport("exp-old", Date.now() - 1000);

    startBackupTtlCleaner();
    startBackupTtlCleaner();
    startBackupTtlCleaner();
    await vi.advanceTimersByTimeAsync(0);

    // Three starts, one job, one sweep: a second job would double the audit entry.
    expect(scheduler.snapshot().jobs.map((job) => job.name)).toEqual(["backup-ttl-cleaner"]);
    expect(listAudit(100, 0, { action: "export.expired" })).toHaveLength(1);
  });

  it("sweeps at the scheduler's start and again on its five-minute interval, until it is stopped", async () => {
    vi.useFakeTimers();
    const scheduler = startGatewayScheduler();
    seedReadyExport("exp-a", Date.now() - 1000);
    startBackupTtlCleaner();
    expect(scheduler.snapshot().jobs).toMatchObject([{ name: "backup-ttl-cleaner", intervalMs: 5 * 60 * 1000 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(getExport("exp-a")?.status).toBe("expired");

    // A second export expires after the first sweep; the next sweep catches it.
    seedReadyExport("exp-b", Date.now() - 1000);
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1000);
    expect(getExport("exp-b")?.status).toBe("ready");
    await vi.advanceTimersByTimeAsync(1000);
    expect(getExport("exp-b")?.status).toBe("expired");

    // Stopped, its job leaves the scheduler and sweeps nothing more.
    stopBackupTtlCleaner();
    expect(scheduler.snapshot().jobs).toEqual([]);
    seedReadyExport("exp-c", Date.now() - 1000);
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    expect(getExport("exp-c")?.status).toBe("ready");
  });

  it("survives a part directory that is already gone", async () => {
    const outDir = seedReadyExport("exp-old", Date.now() - 1000);
    nodeFs.rmSync(outDir, { recursive: true, force: true });

    await sweepOnce();

    // Best-effort deletion: the row is still marked and audited.
    expect(getExport("exp-old")?.status).toBe("expired");
    expect(listAudit(100, 0, { action: "export.expired" })).toHaveLength(1);
  });
});
