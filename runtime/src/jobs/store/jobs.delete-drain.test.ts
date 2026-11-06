/**
 * What a delete owes: the job's queued announcements die with it, and the id
 * cannot be written again.
 *
 * The 0.3.212 shakedown of tenant-1a2b3c4e watched a deleted job keep talking --
 * a completion announcement re-announcing success with links into a workspace
 * that had already been settled, arriving two minutes after `job_delete`
 * (private-repo/1p/plans/job-stale-events/PLAN.md). Reading the paths found a worse sibling: the
 * store's upsert would let a save from a snapshot older than the delete
 * RE-CREATE the row.
 *
 * Both halves run against real stores on temp paths, because both are SQL: the
 * announcements are rows in `session_input_queue` (1p.db) and the tombstone
 * is a row in `job_tombstones` (orchestration.db). Every "nothing was written"
 * assertion here is paired with a control that proves the same fixture was
 * writable -- a second, live job in the same run.
 */

import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ logWarn: vi.fn() }));

vi.mock("../../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../logger.js")>()),
  logWarn: mocks.logWarn,
}));

import { createSessionInputQueueStore } from "../../agents/session-input/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { JOB_DELETED_REFUSAL_CODE, isJobDeletedError } from "./job-deleted.js";
import { deleteJob, getJob, jobDeletedAt, jobExists, saveJob } from "./jobs.js";
import { dropTempStore, makeTempStoreDir, mkJob } from "./store-test-support.js";

const OPERATOR = "agent:main:aa:operator-chat";

let tmpDir: string;

beforeEach(() => {
  vi.clearAllMocks();
  tmpDir = makeTempStoreDir("jobs-delete-drain");
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "orchestration.db"));
  setPlayerOneDbPathForTests(nodePath.join(tmpDir, "1p.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  dropTempStore(tmpDir);
});

function queue() {
  return createSessionInputQueueStore(getPlayerOneDb());
}

/** A job lifecycle announcement, exactly as `completion-turn.ts` builds it. */
function enqueueAnnouncement(params: {
  jobId: string;
  sessionKey?: string;
  type: "job-completion" | "job-cancelled" | "job-cancelled-stop";
  now?: number;
}) {
  return queue().enqueue(
    {
      sessionKey: params.sessionKey ?? OPERATOR,
      idempotencyKey: `${params.type}:${params.jobId}`,
      input: {
        kind: "system",
        type: params.type,
        text: `The delegated job ${params.jobId} has finished.`,
        severity: "info",
        data: { source: "job-orchestrator", jobId: params.jobId, jobTitle: `Job ${params.jobId}` },
      },
    },
    // Real-clock stamps: the drop compares a row's lease against `Date.now()`,
    // so a fixture on a toy timeline would read every lease as long expired.
    { now: params.now ?? Date.now() },
  );
}

function queuedIdempotencyKeys(): string[] {
  return (
    getPlayerOneDb().prepare("SELECT idempotency_key FROM session_input_queue ORDER BY rowid").all() as Array<{
      idempotency_key: string;
    }>
  ).map((row) => row.idempotency_key);
}

function receiptOutcome(idempotencyKey: string): string | undefined {
  const row = getPlayerOneDb()
    .prepare("SELECT outcome FROM session_input_receipts WHERE idempotency_key = ?")
    .get(idempotencyKey) as { outcome?: string } | undefined;
  return row?.outcome;
}

function warnings(): string[] {
  return mocks.logWarn.mock.calls.map((call) => String(call[0]));
}

describe("deleteJob drains the queue the job's announcements live in", () => {
  it("drops every queued entry the job owns, and leaves every other job's alone", async () => {
    await saveJob(mkJob("job-gone", { operatorSession: OPERATOR }));
    await saveJob(mkJob("job-live", { operatorSession: OPERATOR }));
    enqueueAnnouncement({ jobId: "job-gone", type: "job-completion" });
    enqueueAnnouncement({ jobId: "job-gone", type: "job-cancelled" });
    // The worker interrupt: a different chat, the same job.
    enqueueAnnouncement({
      jobId: "job-gone",
      type: "job-cancelled-stop",
      sessionKey: "agent:worker:job-gone:task-1",
    });
    enqueueAnnouncement({ jobId: "job-live", type: "job-completion" });
    expect(queuedIdempotencyKeys()).toHaveLength(4);

    await deleteJob("job-gone");

    // The control: the live job's announcement is still queued, which is what
    // makes "the deleted job's are gone" a statement about the job rather than
    // about an emptied table.
    expect(queuedIdempotencyKeys()).toEqual(["job-completion:job-live"]);
    expect(receiptOutcome("job-completion:job-gone")).toBe("dropped");
    expect(receiptOutcome("job-cancelled-stop:job-gone")).toBe("dropped");
    expect(receiptOutcome("job-completion:job-live")).toBeUndefined();
  });

  it("says how many it dropped, in one line, naming the chat they were addressed to", async () => {
    await saveJob(
      mkJob("job-loud", {
        operatorSession: OPERATOR,
        status: "completed",
        orchestrator: { completionNotifiedAt: "2026-09-15T10:00:00.000Z" },
      }),
    );
    enqueueAnnouncement({ jobId: "job-loud", type: "job-completion" });

    await deleteJob("job-loud");

    const line = warnings().find((text) => text.includes("job-loud"));
    expect(line).toBeDefined();
    expect(line).toContain("dropped 1 queued session-input announcement(s)");
    expect(line).toContain("left 0 already handed to a running turn");
    expect(line).toContain(OPERATOR);
    // The half this layer cannot reach is stated rather than implied.
    expect(line).toContain("cannot be recalled");
  });

  it("does not recall a delivery a drainer already holds", async () => {
    await saveJob(mkJob("job-inflight", { operatorSession: OPERATOR }));
    enqueueAnnouncement({ jobId: "job-inflight", type: "job-completion" });
    enqueueAnnouncement({
      jobId: "job-inflight",
      type: "job-cancelled-stop",
      sessionKey: "agent:worker:job-inflight:task-1",
    });
    // One of the two is claimed with a live lease: it is being delivered now.
    const claimed = queue().claimReadyHeads({ owner: "drainer", now: Date.now(), leaseMs: 30_000, limit: 1 });
    expect(claimed).toHaveLength(1);

    await deleteJob("job-inflight");

    expect(queuedIdempotencyKeys()).toEqual([claimed[0].idempotencyKey]);
    const line = warnings().find((text) => text.includes("job-inflight"));
    expect(line).toContain("dropped 1 queued session-input announcement(s)");
    expect(line).toContain("left 1 already handed to a running turn");
  });

  it("deletes a job with nothing queued without saying anything about queues", async () => {
    await saveJob(mkJob("job-quiet", { operatorSession: OPERATOR }));

    await expect(deleteJob("job-quiet")).resolves.toMatchObject({ deleted: true });

    expect(warnings().filter((text) => text.includes("job-quiet"))).toEqual([]);
  });
});

describe("a deleted job cannot come back", () => {
  it("refuses a save from a snapshot taken before the delete, by code", async () => {
    const snapshot = mkJob("job-stale", { operatorSession: OPERATOR });
    await saveJob(snapshot);
    await deleteJob("job-stale");

    // The exact resurrection: the caller still holds the Job object it read
    // before the delete, and the store's INSERT ... ON CONFLICT would take it.
    await expect(saveJob(snapshot)).rejects.toMatchObject({
      name: "JobDeletedError",
      code: JOB_DELETED_REFUSAL_CODE,
      jobId: "job-stale",
    });
    await expect(saveJob(snapshot)).rejects.toSatisfy(isJobDeletedError);
    expect(await getJob("job-stale")).toBeNull();
    expect(jobExists("job-stale")).toBe(false);
    expect(jobDeletedAt("job-stale")).toEqual(expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/));

    // The control: the same store, in the same run, still takes a write for a
    // job that was not deleted.
    const live = mkJob("job-alive", { operatorSession: OPERATOR });
    await saveJob(live);
    expect(await getJob("job-alive")).toMatchObject({ id: "job-alive" });
  });

  it("carries the remedy in the refusal, so the caller is not left guessing", async () => {
    const snapshot = mkJob("job-msg");
    await saveJob(snapshot);
    await deleteJob("job-msg");

    await expect(saveJob(snapshot)).rejects.toThrow(/was deleted at .* and cannot be written again/);
    // Marked at birth as a deliberate refusal, not a subsystem fault.
    await expect(saveJob(snapshot)).rejects.toMatchObject({ platformRefusal: true });
  });

  it("keeps a job re-created at the same id writable", async () => {
    // The backup restore upserts the `jobs` row directly (backup/apply-entities.ts).
    // A tombstone must not poison the id for ever: a row that is present again
    // is a job, whatever happened to its predecessor.
    const job = mkJob("job-restored", { operatorSession: OPERATOR });
    await saveJob(job);
    await deleteJob("job-restored");
    getOrchestrationDb()
      .prepare(
        `INSERT INTO jobs (id, title, description, status, createdAt, updatedAt)
         VALUES ('job-restored', 'restored', 'desc', 'active', '2026-09-15T00:00:00.000Z', '2026-09-15T00:00:00.000Z')`,
      )
      .run();

    await expect(saveJob({ ...job, title: "restored and edited" })).resolves.toBeUndefined();
    expect(await getJob("job-restored")).toMatchObject({ title: "restored and edited" });
  });

  it("does not tombstone an id the delete did not remove", async () => {
    await expect(deleteJob("job-never-existed")).resolves.toEqual({ deleted: false });

    expect(jobDeletedAt("job-never-existed")).toBeUndefined();
    // A save for that id is an ordinary create, not a resurrection.
    await saveJob(mkJob("job-never-existed"));
    expect(await getJob("job-never-existed")).toMatchObject({ id: "job-never-existed" });
  });
});
