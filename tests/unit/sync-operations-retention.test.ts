// Retention coverage for sync_operations.
//
// The table had no retention and grew at a fixed 1,440 rows/day (one row per
// mounted workspace per minute from the periodic poll), reaching 48,492 rows on
// mai. The obvious fix -- a flat cap or an age cutoff, exactly what bounds
// domain_events in the same maintenance pass -- is WRONG here and loses user
// data, because two call sites treat the existence of an old `done` row as a
// permanent "this pair is baselined" sentinel:
//
//   - firstBisync, keyed (jobId, remoteId)
//   - workspaceMountHasSuccessfulSync, keyed mountId
//
// Drop a sentinel and the next bisync runs with --resync, imposing rclone's
// path1-wins conflict resolution on a live mount.
//
// The trap tests below are the ones that matter: they fail if anyone later
// replaces the per-group predicate with an age cutoff.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setDbPathForTests, closeDb, getDb } from "../../plugin/src/db.js";
import { pruneSyncOperations } from "../../plugin/src/sync-operations-retention.js";
import { workspaceMountHasSuccessfulSync } from "../../plugin/src/tools/workspace-sync.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "sync-operations-retention-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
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

/** An ISO stamp `daysAgo` days before now, so it is safely beyond minAgeMs. */
function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function countRows(): number {
  const row = getDb().prepare("SELECT COUNT(*) AS n FROM sync_operations").get() as { n?: number };
  return Number(row?.n ?? 0);
}

function rowExists(id: string): boolean {
  return Boolean(getDb().prepare("SELECT 1 AS hit FROM sync_operations WHERE id = ?").get(id));
}

/**
 * firstBisync is computed inline in runWorkspaceSync and is not exported, so it
 * is pinned here by its exact query. If that query changes, this must change
 * with it -- that is the point.
 */
function hasCompletedBisyncForPair(jobId: string, remoteId: string): boolean {
  return Boolean(
    getDb()
      .prepare(
        "SELECT 1 FROM sync_operations WHERE jobId = ? AND remoteId = ? AND direction = 'bisync' AND status = 'done' LIMIT 1",
      )
      .get(jobId, remoteId),
  );
}

describe("pruneSyncOperations", () => {
  it("keeps an idle mount's baseline sentinel however old it is (the trap)", async () => {
    // One ancient successful baseline, then a long tail of newer failures. An
    // age cutoff or a flat "keep newest N" deletes the baseline, and the next
    // bisync silently re-runs with --resync.
    insertOp({ id: "baseline", status: "done", startedAt: daysAgo(400) });
    for (let i = 0; i < 60; i += 1) {
      insertOp({ id: `fail-${i}`, status: "failed", startedAt: daysAgo(100 - i) });
    }
    expect(workspaceMountHasSuccessfulSync("mount-1")).toBe(true);
    expect(hasCompletedBisyncForPair("job-1", "remote-1")).toBe(true);

    const deleted = await pruneSyncOperations({ cap: 50 });

    expect(deleted).toBeGreaterThan(0);
    expect(rowExists("baseline")).toBe(true);
    // Both sentinel readers must answer exactly as they did before the prune.
    expect(workspaceMountHasSuccessfulSync("mount-1")).toBe(true);
    expect(hasCompletedBisyncForPair("job-1", "remote-1")).toBe(true);
  });

  it("keeps the job-path pair sentinel for rows carrying no mountId", async () => {
    // Job-path rows are inserted without a mountId. They must group by their
    // sync pair rather than collapsing into one bucket keyed on NULL.
    insertOp({ id: "pair-baseline", mountId: null, jobId: "job-A", remoteId: "remote-A", status: "done", startedAt: daysAgo(400) });
    for (let i = 0; i < 60; i += 1) {
      insertOp({
        id: `pair-fail-${i}`,
        mountId: null,
        jobId: "job-A",
        remoteId: "remote-A",
        status: "failed",
        startedAt: daysAgo(100 - i),
      });
    }
    insertOp({ id: "other-pair", mountId: null, jobId: "job-B", remoteId: "remote-B", status: "done", startedAt: daysAgo(300) });

    await pruneSyncOperations({ cap: 50 });

    expect(rowExists("pair-baseline")).toBe(true);
    expect(hasCompletedBisyncForPair("job-A", "remote-A")).toBe(true);
    // A small group must not be pruned just because a large sibling group was.
    expect(rowExists("other-pair")).toBe(true);
    expect(hasCompletedBisyncForPair("job-B", "remote-B")).toBe(true);
  });

  it("bounds a group to the cap and keeps the newest rows", async () => {
    for (let i = 0; i < 200; i += 1) {
      insertOp({ id: `op-${i}`, startedAt: daysAgo(300 - i) });
    }

    const deleted = await pruneSyncOperations({ cap: 50 });

    // Every row here is `done`, so the sentinel is the newest row and already
    // sits inside the cap. The floor only adds rows back in the idle-mount case
    // the trap tests cover, which is exactly the intent.
    expect(deleted).toBe(150);
    expect(countRows()).toBe(50);
    expect(rowExists("op-199")).toBe(true); // newest
    expect(rowExists("op-150")).toBe(true); // cap-th newest
    expect(rowExists("op-149")).toBe(false); // first beyond the cap
    expect(rowExists("op-0")).toBe(false);
  });

  it("prunes each group independently rather than globally", async () => {
    for (let i = 0; i < 120; i += 1) {
      insertOp({ id: `big-${i}`, mountId: "mount-big", startedAt: daysAgo(300 - i) });
    }
    for (let i = 0; i < 5; i += 1) {
      insertOp({ id: `small-${i}`, mountId: "mount-small", startedAt: daysAgo(300 - i) });
    }

    await pruneSyncOperations({ cap: 50 });

    // The small mount is untouched: a global cap would have eaten it.
    for (let i = 0; i < 5; i += 1) {
      expect(rowExists(`small-${i}`)).toBe(true);
    }
    expect(rowExists("big-119")).toBe(true);
    expect(rowExists("big-1")).toBe(false);
  });

  it("never deletes a running row or one newer than minAgeMs", async () => {
    insertOp({ id: "running-old", status: "running", startedAt: daysAgo(400) });
    for (let i = 0; i < 80; i += 1) {
      insertOp({ id: `recent-${i}`, status: "failed", startedAt: new Date(Date.now() - i * 1000).toISOString() });
    }

    await pruneSyncOperations({ cap: 10 });

    // In flight, and older than everything else: still not ours to delete.
    expect(rowExists("running-old")).toBe(true);
    // All 80 are inside the 1h protection window despite the cap of 10.
    for (let i = 0; i < 80; i += 1) {
      expect(rowExists(`recent-${i}`)).toBe(true);
    }
  });

  it("does nothing when every group is under the cap", async () => {
    for (let i = 0; i < 10; i += 1) {
      insertOp({ id: `op-${i}`, startedAt: daysAgo(300 - i) });
    }

    expect(await pruneSyncOperations({ cap: 50 })).toBe(0);
    expect(countRows()).toBe(10);
  });
});
