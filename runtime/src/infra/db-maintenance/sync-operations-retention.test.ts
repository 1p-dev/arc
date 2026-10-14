// Retention coverage for sync_operations.
//
// The table had no retention and grew at a fixed 1,440 rows/day (one row per
// mounted workspace per minute from the periodic poll), reaching 48,492 rows on
// mai. #463 bounded it per group, but had to keep one `done` row per pair alive
// forever because two call sites read that row's existence as "this pair is
// baselined" (the #467 defect).
//
// #467 phase 2 moved that fact into `sync_baselines`, so this table is now a
// plain log and the floor applies ONLY while the durable table is unseeded.
// The readers' behaviour across a prune is pinned in
// sync-baselines-authority.test.ts; what remains here is the log's own
// retention shape.

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { pruneSyncOperations } from "./sync-operations-retention.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "sync-operations-retention-"));
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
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
  getOrchestrationDb()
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
  const row = getOrchestrationDb().prepare("SELECT COUNT(*) AS n FROM sync_operations").get() as {
    n?: number;
  };
  return row?.n ?? 0;
}

function rowExists(id: string): boolean {
  return Boolean(getOrchestrationDb().prepare("SELECT 1 AS hit FROM sync_operations WHERE id = ?").get(id));
}

describe("pruneSyncOperations", () => {
  it("drops an ancient done row like any other (the old trap, inverted)", async () => {
    // Before #467 phase 2 this test asserted the opposite: that the ancient
    // `done` row SURVIVED, because two readers inferred the pair's baseline
    // from its existence. That fact lives in sync_baselines now, so the row
    // is ordinary history and the cap applies to it.
    insertOp({ id: "baseline", status: "done", startedAt: daysAgo(400) });
    for (let i = 0; i < 60; i += 1) {
      insertOp({ id: `fail-${i}`, status: "failed", startedAt: daysAgo(100 - i) });
    }

    const deleted = await pruneSyncOperations({ cap: 50 });

    expect(deleted).toBeGreaterThan(0);
    expect(rowExists("baseline")).toBe(false);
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
      insertOp({
        id: `recent-${i}`,
        status: "failed",
        startedAt: new Date(Date.now() - i * 1000).toISOString(),
      });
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

  it("groups the mountless job rows by their sync pair, not by NULL", async () => {
    // The job-path inserts carry no mountId. Grouping them on the bare column
    // would collapse every job, remote and direction into one bucket, so a
    // busy pair would evict an idle pair's whole history.
    for (let i = 0; i < 80; i += 1) {
      insertOp({ id: `busy-${i}`, mountId: null, jobId: "job-busy", startedAt: daysAgo(300 - i) });
    }
    for (let i = 0; i < 4; i += 1) {
      insertOp({ id: `idle-${i}`, mountId: null, jobId: "job-idle", startedAt: daysAgo(300 - i) });
    }

    await pruneSyncOperations({ cap: 50 });

    for (let i = 0; i < 4; i += 1) {
      expect(rowExists(`idle-${i}`)).toBe(true);
    }
    expect(rowExists("busy-79")).toBe(true);
    expect(rowExists("busy-0")).toBe(false);
  });

  it("separates the same job by remote and by direction", async () => {
    for (let i = 0; i < 60; i += 1) {
      insertOp({ id: `up-${i}`, mountId: null, direction: "up", startedAt: daysAgo(300 - i) });
    }
    insertOp({ id: "down-1", mountId: null, direction: "down", startedAt: daysAgo(400) });
    insertOp({ id: "other-remote", mountId: null, remoteId: "remote-2", startedAt: daysAgo(400) });

    await pruneSyncOperations({ cap: 50 });

    // Each is a group of one, so the cap never applies to it however old it is.
    expect(rowExists("down-1")).toBe(true);
    expect(rowExists("other-remote")).toBe(true);
  });

  it("keeps a row that ties with the cap boundary rather than cutting it", async () => {
    // The delete is `startedAt < cutoff`, so a group whose cap-th and
    // cap+1-th rows share a timestamp keeps both. Erring towards keeping is
    // the safe direction for a history surface.
    const shared = daysAgo(100);
    for (let i = 0; i < 3; i += 1) {
      insertOp({ id: `tied-${i}`, startedAt: shared });
    }
    for (let i = 0; i < 5; i += 1) {
      insertOp({ id: `older-${i}`, startedAt: daysAgo(200 + i) });
    }

    await pruneSyncOperations({ cap: 2 });

    expect(rowExists("tied-0")).toBe(true);
    expect(rowExists("tied-1")).toBe(true);
    expect(rowExists("tied-2")).toBe(true);
    expect(rowExists("older-0")).toBe(false);
  });

  it("takes the cap from PLAYER_ONE_SYNC_OPERATION_CAP when the caller passes none", async () => {
    const saved = process.env.PLAYER_ONE_SYNC_OPERATION_CAP;
    process.env.PLAYER_ONE_SYNC_OPERATION_CAP = "5";
    try {
      for (let i = 0; i < 40; i += 1) {
        insertOp({ id: `op-${i}`, startedAt: daysAgo(300 - i) });
      }
      expect(await pruneSyncOperations()).toBe(35);
      expect(countRows()).toBe(5);
    } finally {
      if (saved === undefined) {
        delete process.env.PLAYER_ONE_SYNC_OPERATION_CAP;
      } else {
        process.env.PLAYER_ONE_SYNC_OPERATION_CAP = saved;
      }
    }
  });

  it("ignores a junk env cap and uses the default of 50", async () => {
    const saved = process.env.PLAYER_ONE_SYNC_OPERATION_CAP;
    process.env.PLAYER_ONE_SYNC_OPERATION_CAP = "0";
    try {
      for (let i = 0; i < 40; i += 1) {
        insertOp({ id: `op-${i}`, startedAt: daysAgo(300 - i) });
      }
      // A cap of 0 read literally would empty the table on the next tick.
      expect(await pruneSyncOperations()).toBe(0);
      expect(countRows()).toBe(40);
    } finally {
      if (saved === undefined) {
        delete process.env.PLAYER_ONE_SYNC_OPERATION_CAP;
      } else {
        process.env.PLAYER_ONE_SYNC_OPERATION_CAP = saved;
      }
    }
  });
});
