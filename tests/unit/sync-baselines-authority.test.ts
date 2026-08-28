import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, markSyncBaselinesAuthoritative, setDbPathForTests } from "openclaw/plugin-sdk/easy-orchestration-db";
import { recordSyncBaseline } from "../../plugin/src/sync-baselines.js";
import { pruneSyncOperations } from "../../plugin/src/sync-operations-retention.js";
import { refreshSyncOperation, workspaceMountHasSuccessfulSync, workspaceSync } from "../../plugin/src/tools/workspace-sync.js";

// #467 phase 2. `sync_baselines` is now THE answer to "has this pair
// baselined?", and `sync_operations` is a log that may lose any row.
//
// Until now both resync deciders answered from whether an old `done` row still
// EXISTED in the log, which made a disposable row load-bearing and forced a
// never-delete floor onto the log's retention (#463). Phase 1 wrote the new
// table alongside and compared the two on every read, live, with no
// disagreement. This is the switch.
//
// The property that matters is the data-loss arm: a re-baseline imposes
// rclone's path1-wins conflict resolution on live files, so it must take TWO
// independent absences -- our record AND rclone's own listing -- and neither a
// pruned log row nor a database hiccup may stand in for either.

let root: string;
const NOW = "2026-08-22T10:00:00.000Z";
const OLD = "2025-07-01T10:00:00.000Z";

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "easy-sync-authority-"));
  setDbPathForTests(path.join(root, "orchestration.db"));
  const db = getDb();
  db.prepare(
    `INSERT INTO jobs (id, title, description, createdAt, updatedAt, workspaces)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("job-1", "Job", "desc", NOW, NOW, JSON.stringify([{ provider: "local", uri: "/workspace/job-1" }]));
  db.prepare(
    `INSERT INTO workspace_remotes (id, remoteName, provider, connectionRefId, connectionProjectId, createdAt)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("remote-1", "drive", "gdrive", null, "project-1", NOW);
});

afterEach(async () => {
  vi.restoreAllMocks();
  closeDb();
  setDbPathForTests(null);
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
});

/** rclone answers every rc call; the baseline probe finds nothing. */
function mockRcloneNoListing(): { statCalls: () => number } {
  let stats = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith("/config/paths")) {
      return new Response(JSON.stringify({ cache: "/config/.cache/rclone" }), { status: 200 });
    }
    if (url.endsWith("/operations/stat")) {
      stats += 1;
      return new Response(JSON.stringify({ item: null }), { status: 200 });
    }
    // The submit answers with a job id, and the job/status poll that follows
    // answers FINISHED. `workspaceSync` resolves on submit but its queued task
    // goes on to pollOperationToCompletion, which sleeps 2s between polls: an
    // unfinished answer leaves a timer that fires after afterEach has closed
    // this test's database, against the NEXT test's ("database is not open",
    // seen as a flake) -- or, after the last test, against the real default
    // path. Finishing the job here ends the poll inside the test that started it.
    if (url.endsWith("/job/status")) {
      return new Response(JSON.stringify({ finished: true, success: true, error: "", output: { error: false, result: "" } }), { status: 200 });
    }
    if (url.endsWith("/core/stats")) {
      return new Response(JSON.stringify({ lastError: "" }), { status: 200 });
    }
    return new Response(JSON.stringify({ jobid: 7 }), { status: 200 });
  });
  return { statCalls: () => stats };
}

function insertDoneRow(id: string, opts: { mountId?: string | null; startedAt?: string } = {}): void {
  getDb()
    .prepare(
      `INSERT INTO sync_operations (id, jobId, remoteId, mountId, direction, status, startedAt, completedAt)
       VALUES (?, ?, ?, ?, 'bisync', 'done', ?, ?)`,
    )
    .run(id, "job-1", "remote-1", opts.mountId ?? null, opts.startedAt ?? OLD, opts.startedAt ?? OLD);
}

const rowResync = (operationId: string) =>
  (getDb().prepare("SELECT resync FROM sync_operations WHERE id = ?").get(operationId) as Record<string, unknown>).resync;

const jobSync = () => workspaceSync({ jobId: "job-1", remoteId: "remote-1", direction: "bisync", subPath: "knowledge" });

describe("the log no longer vouches for a baseline (#467 phase 2)", () => {
  it("does not re-baseline a pair whose record exists even though no done row survives in the log", async () => {
    // The state retention now produces routinely: the pair's `done` rows have
    // all been pruned, and only `sync_baselines` remembers it. Under the old
    // readers this pair was "never baselined"; with rclone finding no listing
    // either, the old code submitted a resync.
    const rclone = mockRcloneNoListing();
    recordSyncBaseline({ jobId: "job-1", remoteId: "remote-1", direction: "bisync", baselinedAt: OLD });

    const { operationId } = await jobSync();

    expect(rowResync(operationId)).toBe(0);
    // Our record answered, so rclone was never asked: the probe is the rescue
    // for a MISSING record, not a second opinion on a present one.
    expect(rclone.statCalls()).toBe(0);
  });

  it("does not let a surviving done row stand in for a record that is absent", async () => {
    // The inverse: the log still has a `done` row but the durable table has
    // none. Under the old reader the log alone said "baselined". Now it says
    // nothing, the record is absent, and the decision falls to rclone -- which
    // here has no listing either, so BOTH absences hold and a resync is right.
    const rclone = mockRcloneNoListing();
    insertDoneRow("op-old");

    const { operationId } = await jobSync();

    expect(rowResync(operationId)).toBe(1);
    expect(rclone.statCalls()).toBe(1);
  });

  it("answers the mount reader from the record, not the log", () => {
    insertDoneRow("op-mount", { mountId: "mount-1" });
    // A done row without a record: the old reader said true.
    expect(workspaceMountHasSuccessfulSync("mount-1")).toBe(false);

    recordSyncBaseline({ jobId: "job-1", remoteId: "remote-1", direction: "bisync", mountId: "mount-2", baselinedAt: OLD });
    // A record without a done row: the old reader said false.
    expect(workspaceMountHasSuccessfulSync("mount-2")).toBe(true);
  });
});

describe("the record is written where a sync completes, not anywhere else (#467 phase 2)", () => {
  // The table is the authority, so its ONE writer has to be pinned through
  // the real completion path. Every other test here seeds the record directly,
  // which proves the readers and proves nothing about the write: with the
  // write removed they all still pass. This one does not.
  function finishJob(opts: { success: boolean }): void {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/core/stats")) {
        return new Response(JSON.stringify({ lastError: "" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ finished: true, success: opts.success, error: opts.success ? "" : "boom", output: { error: !opts.success, result: "" } }),
        { status: 200 },
      );
    });
  }
  function insertRunning(id: string, mountId: string | null): void {
    getDb()
      .prepare(
        `INSERT INTO sync_operations (id, jobId, remoteId, mountId, direction, status, startedAt, rcloneJobId)
         VALUES (?, 'job-1', 'remote-1', ?, 'bisync', 'running', ?, 4242)`,
      )
      .run(id, mountId, NOW);
  }

  it("records the baseline when a bisync completes successfully, on both paths", async () => {
    finishJob({ success: true });
    insertRunning("op-job", null);
    insertRunning("op-mount", "mount-9");

    expect(workspaceMountHasSuccessfulSync("mount-9")).toBe(false);
    await refreshSyncOperation({ operationId: "op-job" });
    await refreshSyncOperation({ operationId: "op-mount" });

    // Both readers now answer from what completion wrote.
    expect(workspaceMountHasSuccessfulSync("mount-9")).toBe(true);
    const rclone = mockRcloneNoListing();
    const { operationId } = await jobSync();
    expect(rowResync(operationId)).toBe(0);
    expect(rclone.statCalls()).toBe(0);
  });

  it("records nothing for a failed pass", async () => {
    finishJob({ success: false });
    insertRunning("op-mount", "mount-9");
    await refreshSyncOperation({ operationId: "op-mount" });
    expect(workspaceMountHasSuccessfulSync("mount-9")).toBe(false);
  });
});

describe("a re-baseline takes two absences, and a broken read is neither (#467 phase 2)", () => {
  it("fails the sync rather than answering 'not baselined' when the record cannot be read", async () => {
    // False is the direction that leads to a resync. A database that cannot
    // answer is not a state in which to decide one: the sync must fail loudly
    // and move nothing, not degrade to a probe that might also fail.
    mockRcloneNoListing();
    getDb().exec("DROP TABLE sync_baselines");

    await expect(jobSync()).rejects.toThrow(/sync_baselines/);

    // Nothing was submitted: no operation row, no rclone job.
    const n = (getDb().prepare("SELECT COUNT(*) AS n FROM sync_operations").get() as { n: number }).n;
    expect(Number(n)).toBe(0);
  });

  it("throws from the mount reader on the same failure", () => {
    getDb().exec("DROP TABLE sync_baselines");
    expect(() => workspaceMountHasSuccessfulSync("mount-1")).toThrow(/sync_baselines/);
  });
});

describe("the log is disposable: pruning it cannot cause a re-baseline (#467 phase 2)", () => {
  // #463's trap test, re-pointed at the new authority rather than deleted.
  // It used to assert that the prune KEPT the ancient done row; it now asserts
  // the prune may DROP it and the readers do not notice.
  it("prunes a pair's last done row and the pair still answers baselined", async () => {
    const rclone = mockRcloneNoListing();
    // The shape that made #463 necessary: one ancient success, then a long
    // tail of newer rows that push it past the cap.
    insertDoneRow("ancient", { startedAt: OLD });
    recordSyncBaseline({ jobId: "job-1", remoteId: "remote-1", direction: "bisync", baselinedAt: OLD });
    for (let i = 0; i < 60; i += 1) {
      const when = new Date(Date.parse(OLD) + (i + 1) * 86_400_000).toISOString();
      getDb()
        .prepare(
          `INSERT INTO sync_operations (id, jobId, remoteId, direction, status, startedAt, completedAt)
           VALUES (?, 'job-1', 'remote-1', 'bisync', 'failed', ?, ?)`,
        )
        .run(`fail-${i}`, when, when);
    }

    const deleted = await pruneSyncOperations({ cap: 50, minAgeMs: 0 });
    expect(deleted).toBeGreaterThan(0);
    // The row the old floor existed to protect is gone.
    expect(getDb().prepare("SELECT 1 AS hit FROM sync_operations WHERE id = 'ancient'").get()).toBeUndefined();

    // And the pair is still baselined, without asking rclone.
    const { operationId } = await jobSync();
    expect(rowResync(operationId)).toBe(0);
    expect(rclone.statCalls()).toBe(0);
  });

  it("keeps the old floor only while the durable table has not been seeded", async () => {
    // The one structural guard: the log is disposable only once
    // `sync_baselines` has been backfilled from it. A tenant whose backfill
    // failed (it retries at each open) must not have the rows it needs pruned
    // out from under it in the meantime.
    getDb().prepare("DELETE FROM meta WHERE key = 'sync_baselines_backfill_v1'").run();
    insertDoneRow("ancient", { startedAt: OLD });
    for (let i = 0; i < 60; i += 1) {
      const when = new Date(Date.parse(OLD) + (i + 1) * 86_400_000).toISOString();
      getDb()
        .prepare(
          `INSERT INTO sync_operations (id, jobId, remoteId, direction, status, startedAt, completedAt)
           VALUES (?, 'job-1', 'remote-1', 'bisync', 'failed', ?, ?)`,
        )
        .run(`fail-${i}`, when, when);
    }

    await pruneSyncOperations({ cap: 50, minAgeMs: 0 });
    expect(getDb().prepare("SELECT 1 AS hit FROM sync_operations WHERE id = 'ancient'").get()).toBeDefined();

    // Seeding lifts the floor on the very next prune.
    getDb().prepare("INSERT INTO meta (key, value) VALUES ('sync_baselines_backfill_v1', ?)").run(NOW);
    await pruneSyncOperations({ cap: 50, minAgeMs: 0 });
    expect(getDb().prepare("SELECT 1 AS hit FROM sync_operations WHERE id = 'ancient'").get()).toBeUndefined();
  });
});

describe("the authority marker names the build by its commit (#467 phase 2)", () => {
  const read = () => {
    const row = getDb().prepare("SELECT value FROM meta WHERE key = 'sync_baselines_authoritative'").get() as { value?: string } | undefined;
    return row?.value ? (JSON.parse(row.value) as Record<string, unknown>) : null;
  };

  it("is written at open, once the backfill marker exists, with a commit", () => {
    // A fresh store runs the backfill (marker set) and then this, at open.
    const marker = read();
    expect(marker).not.toBeNull();
    expect(typeof marker?.commit).toBe("string");
    expect(String(marker?.commit)).not.toBe("");
    expect(typeof marker?.at).toBe("string");
  });

  it("repairs a marker that names no build, and records what it replaced", () => {
    // The shape the first version of this writer left on mai: the raw version
    // accessor preserves the `0.0.0` dev sentinel on purpose, so the marker
    // said "0.0.0" and named nothing. A forensic record that cannot name the
    // build is #576's shape one level down. Repaired once, at the next open.
    getDb()
      .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('sync_baselines_authoritative', ?)")
      .run(JSON.stringify({ at: "2026-08-22T20:27:13.796Z", build: "0.0.0" }));

    markSyncBaselinesAuthoritative(getDb());

    const marker = read();
    expect(typeof marker?.commit).toBe("string");
    expect(String(marker?.commit)).not.toBe("");
    expect(marker?.build).toBeUndefined();
    expect(String(marker?.repairedFrom)).toContain('"0.0.0"');
  });

  it("leaves a marker that carries a commit alone, whatever build wrote it", () => {
    // Write-once is the property: the marker names the FIRST authoritative
    // build, so a later build must not move it.
    getDb()
      .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('sync_baselines_authoritative', ?)")
      .run(JSON.stringify({ at: "2026-08-22T00:00:00.000Z", version: "0.3.169", commit: "first1234" }));

    markSyncBaselinesAuthoritative(getDb());

    expect(read()?.commit).toBe("first1234");
  });

  it("treats an unparseable marker as naming nothing, and repairs it", () => {
    getDb()
      .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('sync_baselines_authoritative', ?)")
      .run("not json");

    markSyncBaselinesAuthoritative(getDb());

    expect(typeof read()?.commit).toBe("string");
    expect(read()?.repairedFrom).toBe("not json");
  });
});
