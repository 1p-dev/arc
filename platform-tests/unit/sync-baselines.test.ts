// Coverage for the explicit sync baseline table (#467).
//
// Two callers decide whether the next bisync runs with `--resync`, and both
// answer from this table, so the sync_operations log can be a log. The
// one-time seed from that log (sync_baselines_backfill_v1) was retired on
// 2026-08-29 once the whole fleet had run it; these cases pin the table's own
// writes and its keying.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb, getOrchestrationDb as getDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  forgetSyncStateForMount,
  forgetSyncStateForRemote,
  forgetSyncStateForWorkspace,
  hasSyncBaselineForMount,
  hasSyncBaselineForPair,
  recordSyncBaseline,
  syncBaselineKey,
} from "../../runtime/src/workspaces/sync-baselines.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "sync-baselines-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

type OpRow = {
  id: string;
  jobId?: string;
  remoteId?: string;
  mountId?: string | null;
  direction?: string;
  status?: string;
  startedAt: string;
};

function insertOp(row: OpRow): void {
  getDb()
    .prepare(
      `INSERT INTO sync_operations (id, jobId, remoteId, mountId, direction, status, startedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.jobId ?? "job-1",
      row.remoteId ?? "remote-1",
      row.mountId === undefined ? "mount-1" : row.mountId,
      row.direction ?? "bisync",
      row.status ?? "done",
      row.startedAt,
    );
}

/** Does the sync_operations log still hold a done row for this mount? */
function logHasDoneRow(mountId: string): boolean {
  return Boolean(
    getDb()
      .prepare("SELECT 1 AS hit FROM sync_operations WHERE mountId = ? AND status = 'done' LIMIT 1")
      .get(mountId),
  );
}

/** A done op plus the baseline the runtime records beside it on success. */
function insertBaselinedOp(row: OpRow & { mountId: string; jobId: string; remoteId: string }): void {
  insertOp(row);
  recordSyncBaseline({
    mountId: row.mountId,
    jobId: row.jobId,
    remoteId: row.remoteId,
    direction: row.direction ?? "bisync",
    baselinedAt: row.startedAt,
  });
}

function countBaselines(): number {
  const row = getDb().prepare("SELECT COUNT(*) AS n FROM sync_baselines").get() as { n?: number };
  return Number(row?.n ?? 0);
}

describe("sync baselines", () => {
  it("records a baseline on success and moves it forward on a later one", async () => {
    recordSyncBaseline({
      jobId: "ws-1",
      remoteId: "rem-1",
      direction: "bisync",
      mountId: "mount-a",
      baselinedAt: "2026-08-01T00:00:00.000Z",
    });
    expect(hasSyncBaselineForMount("mount-a")).toBe(true);
    expect(hasSyncBaselineForPair("ws-1", "rem-1", "bisync")).toBe(true);

    recordSyncBaseline({
      jobId: "ws-1",
      remoteId: "rem-1",
      direction: "bisync",
      mountId: "mount-a",
      baselinedAt: "2026-08-09T00:00:00.000Z",
    });

    expect(countBaselines()).toBe(1);
    const row = getDb()
      .prepare("SELECT baselinedAt FROM sync_baselines WHERE mountId = ?")
      .get("mount-a") as { baselinedAt?: string };
    expect(row?.baselinedAt).toBe("2026-08-09T00:00:00.000Z");
  });

  it("keys a job-path row by its triple so those rows do not collapse together", async () => {
    expect(syncBaselineKey({ jobId: "j", remoteId: "r", direction: "bisync", mountId: "m" })).toBe("m");
    const a = syncBaselineKey({ jobId: "j", remoteId: "r1", direction: "bisync", mountId: null });
    const b = syncBaselineKey({ jobId: "j", remoteId: "r2", direction: "bisync", mountId: null });
    expect(a).not.toBe(b);

    recordSyncBaseline({ jobId: "j", remoteId: "r1", direction: "bisync", baselinedAt: "2026-08-01T00:00:00.000Z" });
    recordSyncBaseline({ jobId: "j", remoteId: "r2", direction: "bisync", baselinedAt: "2026-08-01T00:00:00.000Z" });
    expect(countBaselines()).toBe(2);
  });

  it("forgets a mount's baseline and its log together on detach", async () => {
    insertBaselinedOp({ id: "m1", mountId: "mount-a", jobId: "ws-1", remoteId: "rem-1", startedAt: "2026-08-01T00:00:00.000Z" });
    insertBaselinedOp({ id: "m2", mountId: "mount-b", jobId: "ws-1", remoteId: "rem-2", startedAt: "2026-08-01T00:00:00.000Z" });

    forgetSyncStateForMount("mount-a");

    // Both tables, together: clearing one and not the other would read as a
    // false "would-force-resync" in the shadow log.
    expect(hasSyncBaselineForMount("mount-a")).toBe(false);
    expect(logHasDoneRow("mount-a")).toBe(false);
    // The untouched mount is unaffected.
    expect(hasSyncBaselineForMount("mount-b")).toBe(true);
    expect(logHasDoneRow("mount-b")).toBe(true);
  });

  it("forgets by remote and by workspace", async () => {
    insertBaselinedOp({ id: "r1", mountId: "mount-a", jobId: "ws-1", remoteId: "rem-1", startedAt: "2026-08-01T00:00:00.000Z" });
    insertBaselinedOp({ id: "r2", mountId: "mount-b", jobId: "ws-2", remoteId: "rem-2", startedAt: "2026-08-01T00:00:00.000Z" });

    forgetSyncStateForRemote("rem-1");
    expect(hasSyncBaselineForMount("mount-a")).toBe(false);
    expect(logHasDoneRow("mount-a")).toBe(false);
    expect(hasSyncBaselineForMount("mount-b")).toBe(true);

    forgetSyncStateForWorkspace("ws-2");
    expect(hasSyncBaselineForMount("mount-b")).toBe(false);
    expect(logHasDoneRow("mount-b")).toBe(false);
    expect(countBaselines()).toBe(0);
  });
});
