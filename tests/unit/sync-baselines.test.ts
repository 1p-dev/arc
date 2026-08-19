// Coverage for the explicit sync baseline table (#467, phase 1).
//
// Two callers decide whether the next bisync runs with `--resync`, and both
// currently answer by probing whether an old row still EXISTS in the
// sync_operations log. That makes a disposable log row load-bearing, which is
// why retention there needs a never-delete floor (#463). This table holds the
// fact explicitly so the log can go back to being a log.
//
// Phase 1 changes NO behaviour: the table is written and backfilled, the legacy
// probes still answer, and a shadow comparison logs any disagreement. The tests
// that matter here are the ones pinning that the backfill reproduces the legacy
// answer exactly -- that is the claim phase 2 will rely on.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setDbPathForTests, closeDb, getDb, backfillSyncBaselinesOnce } from "../../plugin/src/db.js";
import {
  forgetSyncStateForMount,
  forgetSyncStateForRemote,
  forgetSyncStateForWorkspace,
  hasSyncBaselineForMount,
  hasSyncBaselineForPair,
  recordSyncBaseline,
  shadowCompareBaseline,
  syncBaselineKey,
} from "../../plugin/src/sync-baselines.js";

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

/** The legacy probe `firstBisync` uses, pinned by its exact query. */
function legacyPairBaselined(jobId: string, remoteId: string): boolean {
  return Boolean(
    getDb()
      .prepare(
        "SELECT 1 FROM sync_operations WHERE jobId = ? AND remoteId = ? AND direction = 'bisync' AND status = 'done' LIMIT 1",
      )
      .get(jobId, remoteId),
  );
}

/** The legacy probe `workspaceMountHasSuccessfulSync` uses. */
function legacyMountBaselined(mountId: string): boolean {
  return Boolean(
    getDb()
      .prepare("SELECT 1 AS hit FROM sync_operations WHERE mountId = ? AND status = 'done' LIMIT 1")
      .get(mountId),
  );
}

/** A fresh test DB backfills empty at open, so clear the marker to re-run it. */
function rerunBackfill(): number | null {
  const db = getDb();
  db.prepare("DELETE FROM meta WHERE key = 'sync_baselines_backfill_v1'").run();
  return backfillSyncBaselinesOnce(db);
}

function countBaselines(): number {
  const row = getDb().prepare("SELECT COUNT(*) AS n FROM sync_baselines").get() as { n?: number };
  return Number(row?.n ?? 0);
}

describe("sync baselines", () => {
  it("backfills an answer identical to the legacy probes for every pair and mount", async () => {
    // A deliberately mixed population: several mounts, a job-path pair with no
    // mountId, a mount whose only rows failed, and an ancient idle baseline.
    insertOp({ id: "a1", mountId: "mount-a", jobId: "ws-1", remoteId: "rem-1", startedAt: "2026-04-01T00:00:00.000Z" });
    insertOp({ id: "a2", mountId: "mount-a", jobId: "ws-1", remoteId: "rem-1", startedAt: "2026-08-01T00:00:00.000Z" });
    insertOp({ id: "b1", mountId: "mount-b", jobId: "ws-1", remoteId: "rem-2", startedAt: "2026-04-02T00:00:00.000Z" });
    insertOp({ id: "c1", mountId: "mount-c", jobId: "ws-2", remoteId: "rem-3", status: "failed", startedAt: "2026-08-02T00:00:00.000Z" });
    insertOp({ id: "d1", mountId: null, jobId: "job-x", remoteId: "rem-4", startedAt: "2026-05-05T00:00:00.000Z" });
    insertOp({ id: "e1", mountId: "mount-e", jobId: "ws-3", remoteId: "rem-5", direction: "pull", startedAt: "2026-06-06T00:00:00.000Z" });

    rerunBackfill();

    // This is the claim the whole migration rests on: for every identity either
    // probe could be asked about, the new table answers exactly as the log does.
    for (const [jobId, remoteId] of [
      ["ws-1", "rem-1"],
      ["ws-1", "rem-2"],
      ["ws-2", "rem-3"],
      ["job-x", "rem-4"],
      ["ws-3", "rem-5"],
      ["ws-9", "rem-9"],
    ] as Array<[string, string]>) {
      expect(hasSyncBaselineForPair(jobId, remoteId, "bisync")).toBe(legacyPairBaselined(jobId, remoteId));
    }
    for (const mountId of ["mount-a", "mount-b", "mount-c", "mount-e", "mount-missing"]) {
      expect(hasSyncBaselineForMount(mountId)).toBe(legacyMountBaselined(mountId));
    }
  });

  it("takes the newest done row per key, not an arbitrary one", async () => {
    insertOp({ id: "old", mountId: "mount-a", startedAt: "2026-04-01T00:00:00.000Z" });
    insertOp({ id: "new", mountId: "mount-a", startedAt: "2026-08-01T00:00:00.000Z" });

    rerunBackfill();

    const row = getDb()
      .prepare("SELECT baselinedAt FROM sync_baselines WHERE mountId = ?")
      .get("mount-a") as { baselinedAt?: string };
    expect(row?.baselinedAt).toBe("2026-08-01T00:00:00.000Z");
  });

  it("keeps two mounts of the same remote in one workspace separate", async () => {
    // The reason the primary key is the mount, not (jobId, remoteId, direction):
    // merging these would let one mount's success suppress a resync the other
    // still needs.
    insertOp({ id: "m1", mountId: "mount-1", jobId: "ws-1", remoteId: "rem-1", startedAt: "2026-08-01T00:00:00.000Z" });
    insertOp({ id: "m2", mountId: "mount-2", jobId: "ws-1", remoteId: "rem-1", status: "failed", startedAt: "2026-08-02T00:00:00.000Z" });

    rerunBackfill();

    expect(hasSyncBaselineForMount("mount-1")).toBe(true);
    expect(hasSyncBaselineForMount("mount-2")).toBe(false);
    expect(countBaselines()).toBe(1);
  });

  it("only ever runs once, and reports null afterwards", async () => {
    insertOp({ id: "a1", mountId: "mount-a", startedAt: "2026-08-01T00:00:00.000Z" });

    expect(rerunBackfill()).toBe(1);
    // Second call sees the marker.
    expect(backfillSyncBaselinesOnce(getDb())).toBeNull();

    insertOp({ id: "a2", mountId: "mount-z", startedAt: "2026-08-02T00:00:00.000Z" });
    expect(backfillSyncBaselinesOnce(getDb())).toBeNull();
    expect(hasSyncBaselineForMount("mount-z")).toBe(false);
  });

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

  it("returns the legacy answer from the shadow comparison and logs a disagreement", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(shadowCompareBaseline("scope", { id: 1 }, true, true)).toBe(true);
    expect(shadowCompareBaseline("scope", { id: 2 }, false, false)).toBe(false);
    expect(warn).not.toHaveBeenCalled();

    // The dangerous direction: the log vouches for a pair the table does not.
    expect(shadowCompareBaseline("scope", { id: 3 }, true, false)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("would-force-resync");

    // The benign direction, once retention ages a log row out from under a
    // baseline this table has kept.
    expect(shadowCompareBaseline("scope", { id: 4 }, false, true)).toBe(false);
    expect(String(warn.mock.calls[1]?.[0])).toContain("benign");
  });

  it("forgets a mount's baseline and its log together on detach", async () => {
    insertOp({ id: "m1", mountId: "mount-a", jobId: "ws-1", remoteId: "rem-1", startedAt: "2026-08-01T00:00:00.000Z" });
    insertOp({ id: "m2", mountId: "mount-b", jobId: "ws-1", remoteId: "rem-2", startedAt: "2026-08-01T00:00:00.000Z" });
    rerunBackfill();

    forgetSyncStateForMount("mount-a");

    // Both tables, together: clearing one and not the other would read as a
    // false "would-force-resync" in the shadow log.
    expect(hasSyncBaselineForMount("mount-a")).toBe(false);
    expect(legacyMountBaselined("mount-a")).toBe(false);
    // The untouched mount is unaffected.
    expect(hasSyncBaselineForMount("mount-b")).toBe(true);
    expect(legacyMountBaselined("mount-b")).toBe(true);
  });

  it("forgets by remote and by workspace", async () => {
    insertOp({ id: "r1", mountId: "mount-a", jobId: "ws-1", remoteId: "rem-1", startedAt: "2026-08-01T00:00:00.000Z" });
    insertOp({ id: "r2", mountId: "mount-b", jobId: "ws-2", remoteId: "rem-2", startedAt: "2026-08-01T00:00:00.000Z" });
    rerunBackfill();

    forgetSyncStateForRemote("rem-1");
    expect(hasSyncBaselineForMount("mount-a")).toBe(false);
    expect(legacyMountBaselined("mount-a")).toBe(false);
    expect(hasSyncBaselineForMount("mount-b")).toBe(true);

    forgetSyncStateForWorkspace("ws-2");
    expect(hasSyncBaselineForMount("mount-b")).toBe(false);
    expect(legacyMountBaselined("mount-b")).toBe(false);
    expect(countBaselines()).toBe(0);
  });
});
