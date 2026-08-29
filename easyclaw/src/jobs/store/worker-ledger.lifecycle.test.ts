// The worker ledger's lifecycle.
//
// The suite beside this one (worker-ledger.test.ts) covers four things:
// identity across DB reconnects, the subagent_ended hook, cancellation intent, and prune
// retention. The module has fifteen exports, and the ones with the sharpest
// edges had no test at all -- the default list's "ended" filter (a hand-written
// copy of which silently omitted `retired` once), the revive that must NOT
// resurrect work that genuinely finished or genuinely broke, the resume that
// checks the whole lane before it un-ends a row, and the startup reaper.

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../easy-db/orchestration-store.js";
import type { WorkerRunStatus } from "../../orchestration/types.js";
import {
  getWorkerRunBySession,
  isWorkerTerminal,
  listWorkerRuns,
  markWorkerEndedFromHook,
  markWorkerLinked,
  markWorkerTerminal,
  pruneOldTerminalWorkerRuns,
  reapStaleWorkerRuns,
  recordWorkerSpawn,
  recordWorkerSpawnResult,
  resumeWorkerSessionForActiveClaim,
  reviveCancelledWorkerRuns,
  touchWorkerSession,
  workerStatusFromHookOutcome,
} from "./worker-ledger.js";

const JOB = "job-wl";
const RUN = "run-wl";
const TASK = "task-wl";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "jobs-core-worker-ledger-"));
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

function spawn(sessionKey: string, over: Partial<Parameters<typeof recordWorkerSpawn>[0]> = {}) {
  return recordWorkerSpawn({
    jobId: JOB,
    runId: RUN,
    taskId: TASK,
    agentId: "worker",
    workerSessionKey: sessionKey,
    ...over,
  });
}

/** Force a row's status and timestamps without going through the writers. */
function forceRow(sessionKey: string, fields: Record<string, string | null>): void {
  const sets = Object.keys(fields)
    .map((k) => `${k} = ?`)
    .join(", ");
  getOrchestrationDb()
    .prepare(`UPDATE job_worker_runs SET ${sets} WHERE workerSessionKey = ?`)
    .run(...Object.values(fields), sessionKey);
}

function seedLane(
  over: {
    jobStatus?: string;
    runStatus?: string;
    taskStatus?: string;
    assignedTo?: string;
    taskSessionKey?: string | null;
  } = {},
): void {
  const db = getOrchestrationDb();
  db.prepare(
    "INSERT INTO jobs (id, title, description, status, createdAt, updatedAt) VALUES (?, 'T', 'd', ?, ?, ?)",
  ).run(JOB, over.jobStatus ?? "active", "2026-08-01", "2026-08-01");
  db.prepare(
    "INSERT INTO runs (id, jobId, instruction, createdAt, status) VALUES (?, ?, 'go', ?, ?)",
  ).run(RUN, JOB, "2026-08-01", over.runStatus ?? "active");
  db.prepare(
    `INSERT INTO tasks (id, jobId, runId, title, createdBy, createdAt, status, assignedTo, sessionKey)
     VALUES (?, ?, ?, 'T', 'c', ?, ?, ?, ?)`,
  ).run(
    TASK,
    JOB,
    RUN,
    "2026-08-01",
    over.taskStatus ?? "claimed",
    over.assignedTo ?? "worker",
    over.taskSessionKey === undefined ? "agent:w:1" : over.taskSessionKey,
  );
}

describe("isWorkerTerminal", () => {
  it.each(["done", "failed", "cancelled", "retired"] as WorkerRunStatus[])(
    "%s is terminal",
    (s) => {
      expect(isWorkerTerminal(s)).toBe(true);
    },
  );

  it.each(["spawning", "running", "stale_unknown"] as WorkerRunStatus[])(
    "%s is not terminal",
    (s) => {
      // stale_unknown means "the run ENDED, outcome unknown" -- ended but not
      // terminal, which is why it is filtered from the default list separately.
      expect(isWorkerTerminal(s)).toBe(false);
    },
  );
});

describe("recordWorkerSpawn", () => {
  it("writes a spawning row and reads it straight back", () => {
    const row = spawn("agent:w:1", {
      parentSessionKey: "agent:c:1",
      coordinatorSessionKey: "agent:c:1",
      spawnIdempotencyKey: "k1",
    });

    expect(row).toMatchObject({
      jobId: JOB,
      runId: RUN,
      taskId: TASK,
      agentId: "worker",
      workerSessionKey: "agent:w:1",
      parentSessionKey: "agent:c:1",
      coordinatorSessionKey: "agent:c:1",
      status: "spawning",
      spawnIdempotencyKey: "k1",
    });
    expect(row.endedAt).toBeUndefined();
    expect(row.error).toBeUndefined();
  });

  it("re-spawning the same session key REUSES the row, resets it to spawning and clears the error", () => {
    // workerSessionKey is UNIQUE; a retry must not leave the previous failure
    // behind on the row it is reusing.
    spawn("agent:w:1");
    markWorkerTerminal({ workerSessionKey: "agent:w:1", status: "failed", error: "boom" });

    const row = spawn("agent:w:1", {
      taskId: "task-2",
      agentId: "other",
      spawnIdempotencyKey: "k2",
    });

    expect(row).toMatchObject({
      status: "spawning",
      taskId: "task-2",
      agentId: "other",
      spawnIdempotencyKey: "k2",
    });
    expect(row.error).toBeUndefined();
    expect(listWorkerRuns({ includeTerminal: true })).toHaveLength(1);
  });
});

describe("the default listing hides every ENDED row", () => {
  it.each(["done", "failed", "cancelled", "retired", "stale_unknown"] as WorkerRunStatus[])(
    "%s does not surface as a live worker",
    (status) => {
      spawn("agent:live:1");
      spawn("agent:ended:1");
      forceRow("agent:ended:1", { status });

      expect(listWorkerRuns({ jobId: JOB }).map((r) => r.workerSessionKey)).toEqual([
        "agent:live:1",
      ]);
      expect(listWorkerRuns({ jobId: JOB, includeTerminal: true })).toHaveLength(2);
    },
  );

  it("an explicit status filter overrides the ended filter", () => {
    spawn("agent:w:1");
    forceRow("agent:w:1", { status: "retired" });

    expect(listWorkerRuns({ status: "retired" }).map((r) => r.workerSessionKey)).toEqual([
      "agent:w:1",
    ]);
    expect(listWorkerRuns({ status: ["done", "retired"] })).toHaveLength(1);
  });

  it("filters by job, run, task and parent session", () => {
    spawn("agent:a:1", {
      jobId: "job-a",
      runId: "run-a",
      taskId: "task-a",
      parentSessionKey: "agent:c:a",
    });
    spawn("agent:b:1", {
      jobId: "job-b",
      runId: "run-b",
      taskId: "task-b",
      parentSessionKey: "agent:c:b",
    });

    expect(listWorkerRuns({ jobId: "job-a" }).map((r) => r.workerSessionKey)).toEqual([
      "agent:a:1",
    ]);
    expect(listWorkerRuns({ runId: "run-b" }).map((r) => r.workerSessionKey)).toEqual([
      "agent:b:1",
    ]);
    expect(listWorkerRuns({ taskId: "task-a" }).map((r) => r.workerSessionKey)).toEqual([
      "agent:a:1",
    ]);
    expect(
      listWorkerRuns({ parentSessionKey: "agent:c:b" }).map((r) => r.workerSessionKey),
    ).toEqual(["agent:b:1"]);
  });

  it("orders by last activity, newest first, and clamps the limit", () => {
    spawn("agent:old:1");
    spawn("agent:new:1");
    forceRow("agent:old:1", { lastSeenAt: "2026-08-01T00:00:00.000Z" });
    forceRow("agent:new:1", { lastSeenAt: "2026-08-09T00:00:00.000Z" });

    expect(listWorkerRuns({ jobId: JOB }).map((r) => r.workerSessionKey)).toEqual([
      "agent:new:1",
      "agent:old:1",
    ]);
    expect(listWorkerRuns({ jobId: JOB, limit: 1 }).map((r) => r.workerSessionKey)).toEqual([
      "agent:new:1",
    ]);
    expect(listWorkerRuns({ jobId: JOB, limit: 0 })).toHaveLength(1);
  });

  it("answers null for a session with no row", () => {
    expect(getWorkerRunBySession("agent:nobody:0")).toBeNull();
  });
});

describe("the running half of the lifecycle", () => {
  it("records the spawn result and moves the row to running", () => {
    spawn("agent:w:1");
    const row = recordWorkerSpawnResult("agent:w:1", "sub-run-1");
    expect(row).toMatchObject({ status: "running", subagentRunId: "sub-run-1" });
  });

  it("linking stamps linkedAt ONCE and promotes spawning to running", () => {
    spawn("agent:w:1");

    const first = markWorkerLinked({
      jobId: JOB,
      taskId: TASK,
      workerSessionKey: "agent:w:1",
      agentId: "renamed",
    });
    expect(first).toMatchObject({ status: "running", agentId: "renamed" });
    const linkedAt = first!.linkedAt;
    expect(linkedAt).toBeTruthy();

    forceRow("agent:w:1", { status: "failed" });
    const second = markWorkerLinked({ jobId: JOB, taskId: TASK, workerSessionKey: "agent:w:1" });

    expect(second!.linkedAt).toBe(linkedAt);
    // Only `spawning` is promoted; a terminal row is not dragged back to life.
    expect(second!.status).toBe("failed");
    expect(second!.agentId).toBe("renamed");
  });

  it("touching bumps lastSeenAt, optionally sets a status, and no-ops without a key", () => {
    spawn("agent:w:1");
    forceRow("agent:w:1", { lastSeenAt: "2020-01-01T00:00:00.000Z" });

    const touched = touchWorkerSession("agent:w:1");
    expect(Date.parse(touched!.lastSeenAt!)).toBeGreaterThan(
      Date.parse("2020-01-01T00:00:00.000Z"),
    );
    expect(touchWorkerSession("agent:w:1", "running")!.status).toBe("running");
    expect(touchWorkerSession(undefined)).toBeNull();
  });

  it("marking terminal records the status, the error and an explicit endedAt", () => {
    spawn("agent:w:1");
    const row = markWorkerTerminal({
      workerSessionKey: "agent:w:1",
      status: "failed",
      error: "boom",
      endedAt: "2026-08-05T00:00:00.000Z",
    });
    expect(row).toMatchObject({
      status: "failed",
      error: "boom",
      endedAt: "2026-08-05T00:00:00.000Z",
    });
    expect(markWorkerTerminal({ workerSessionKey: undefined, status: "done" })).toBeNull();
  });
});

describe("workerStatusFromHookOutcome", () => {
  it("maps a clean end to stale_unknown, not to done", () => {
    // "ok" means the RUN ended, not that the task succeeded: the task board is
    // the authority on that, and calling it done here would forge an outcome.
    expect(workerStatusFromHookOutcome("ok")).toBe("stale_unknown");
  });

  it.each(["killed", "reset", "deleted"])("maps %s to cancelled", (outcome) => {
    expect(workerStatusFromHookOutcome(outcome)).toBe("cancelled");
  });

  it.each([["error"], ["anything-else"], [undefined]])("maps %s to failed", (outcome) => {
    expect(workerStatusFromHookOutcome(outcome as string | undefined)).toBe("failed");
  });
});

describe("markWorkerEndedFromHook", () => {
  it("never overwrites a row that already reached a terminal state", () => {
    spawn("agent:w:1");
    markWorkerTerminal({ workerSessionKey: "agent:w:1", status: "done" });

    const row = markWorkerEndedFromHook({
      targetSessionKey: "agent:w:1",
      outcome: "error",
      error: "late",
    });

    expect(row).toMatchObject({ status: "done" });
    expect(row!.error).toBeUndefined();
  });

  it("takes the run id and the end time from the hook, and the reason when there is no error", () => {
    spawn("agent:w:1");

    const row = markWorkerEndedFromHook({
      targetSessionKey: "agent:w:1",
      runId: "sub-run-9",
      outcome: "killed",
      reason: "operator stopped it",
      endedAt: Date.parse("2026-08-06T00:00:00.000Z"),
    });

    expect(row).toMatchObject({
      status: "cancelled",
      subagentRunId: "sub-run-9",
      error: "operator stopped it",
      endedAt: "2026-08-06T00:00:00.000Z",
    });
  });

  it("is a no-op for an unknown session and for a missing key", () => {
    expect(
      markWorkerEndedFromHook({ targetSessionKey: "agent:nobody:0", outcome: "ok" }),
    ).toBeNull();
    expect(markWorkerEndedFromHook({ outcome: "ok" })).toBeNull();
  });
});

describe("resumeWorkerSessionForActiveClaim", () => {
  it("restores a stale_unknown row when the whole lane still says the claim is live", () => {
    seedLane();
    spawn("agent:w:1");
    markWorkerTerminal({ workerSessionKey: "agent:w:1", status: "stale_unknown", error: "ended" });

    const row = resumeWorkerSessionForActiveClaim({ workerSessionKey: "agent:w:1" });

    expect(row).toMatchObject({ status: "running" });
    expect(row!.endedAt).toBeUndefined();
    expect(row!.error).toBeUndefined();
  });

  it.each([
    ["the job is not active", { jobStatus: "completed" }],
    ["the run is not active", { runStatus: "done" }],
    ["the task is no longer claimed", { taskStatus: "done" }],
    ["the task belongs to another agent", { assignedTo: "someone-else" }],
    ["the task is held by another session", { taskSessionKey: "agent:other:9" }],
  ])("refuses when %s", (_label, lane) => {
    seedLane(lane);
    spawn("agent:w:1");
    markWorkerTerminal({ workerSessionKey: "agent:w:1", status: "stale_unknown" });

    expect(resumeWorkerSessionForActiveClaim({ workerSessionKey: "agent:w:1" })!.status).toBe(
      "stale_unknown",
    );
  });

  it("accepts a claimed task that carries no session key of its own", () => {
    seedLane({ taskSessionKey: null });
    spawn("agent:w:1");
    markWorkerTerminal({ workerSessionKey: "agent:w:1", status: "stale_unknown" });

    expect(resumeWorkerSessionForActiveClaim({ workerSessionKey: "agent:w:1" })!.status).toBe(
      "running",
    );
  });

  it("refuses a lane whose job, run and task rows are missing entirely", () => {
    spawn("agent:w:1");
    markWorkerTerminal({ workerSessionKey: "agent:w:1", status: "stale_unknown" });

    expect(resumeWorkerSessionForActiveClaim({ workerSessionKey: "agent:w:1" })!.status).toBe(
      "stale_unknown",
    );
  });

  it.each(["failed", "cancelled", "done", "retired"] as WorkerRunStatus[])(
    "will not revive a %s worker on an ordinary run start",
    (status) => {
      seedLane();
      spawn("agent:w:1");
      forceRow("agent:w:1", { status });

      expect(resumeWorkerSessionForActiveClaim({ workerSessionKey: "agent:w:1" })!.status).toBe(
        status,
      );
    },
  );

  it("revives a FAILED worker only when the caller says an explicit retry happened", () => {
    seedLane();
    spawn("agent:w:1");
    markWorkerTerminal({ workerSessionKey: "agent:w:1", status: "failed", error: "boom" });

    const row = resumeWorkerSessionForActiveClaim({
      workerSessionKey: "agent:w:1",
      allowFailed: true,
    });

    expect(row).toMatchObject({ status: "running" });
    expect(row!.error).toBeUndefined();
  });

  it("still refuses a CANCELLED worker even with allowFailed", () => {
    seedLane();
    spawn("agent:w:1");
    markWorkerTerminal({ workerSessionKey: "agent:w:1", status: "cancelled" });

    expect(
      resumeWorkerSessionForActiveClaim({ workerSessionKey: "agent:w:1", allowFailed: true })!
        .status,
    ).toBe("cancelled");
  });

  it("answers null for a missing key and for a session with no row", () => {
    expect(resumeWorkerSessionForActiveClaim({})).toBeNull();
    expect(resumeWorkerSessionForActiveClaim({ workerSessionKey: "agent:nobody:0" })).toBeNull();
  });
});

describe("reviveCancelledWorkerRuns", () => {
  it("brings a job's benched crew back as running, with the tombstone fields cleared", () => {
    spawn("agent:w:1");
    spawn("agent:w:2");
    markWorkerTerminal({
      workerSessionKey: "agent:w:1",
      status: "cancelled",
      error: "job cancelled",
    });
    markWorkerTerminal({
      workerSessionKey: "agent:w:2",
      status: "cancelled",
      error: "job cancelled",
    });

    const result = reviveCancelledWorkerRuns({ jobId: JOB });

    expect(result.revived).toBe(2);
    expect(result.workerSessionKeys.toSorted()).toEqual(["agent:w:1", "agent:w:2"]);
    for (const key of ["agent:w:1", "agent:w:2"]) {
      const row = getWorkerRunBySession(key)!;
      expect(row.status).toBe("running");
      expect(row.endedAt).toBeUndefined();
      expect(row.error).toBeUndefined();
    }
  });

  it.each(["done", "failed", "stale_unknown", "retired"] as WorkerRunStatus[])(
    "leaves a %s worker alone -- the cancellation did not cause that outcome",
    (status) => {
      spawn("agent:w:1");
      forceRow("agent:w:1", { status });

      expect(reviveCancelledWorkerRuns({ jobId: JOB })).toEqual({
        revived: 0,
        workerSessionKeys: [],
      });
      expect(getWorkerRunBySession("agent:w:1")!.status).toBe(status);
    },
  );

  it("scopes to one run when a runId is given", () => {
    spawn("agent:w:1", { runId: "run-a" });
    spawn("agent:w:2", { runId: "run-b" });
    markWorkerTerminal({ workerSessionKey: "agent:w:1", status: "cancelled" });
    markWorkerTerminal({ workerSessionKey: "agent:w:2", status: "cancelled" });

    expect(reviveCancelledWorkerRuns({ jobId: JOB, runId: "run-a" }).workerSessionKeys).toEqual([
      "agent:w:1",
    ]);
    expect(getWorkerRunBySession("agent:w:2")!.status).toBe("cancelled");
  });

  it("does not reach into another job", () => {
    spawn("agent:w:1", { jobId: "job-other" });
    markWorkerTerminal({ workerSessionKey: "agent:w:1", status: "cancelled" });

    expect(reviveCancelledWorkerRuns({ jobId: JOB }).revived).toBe(0);
  });
});

describe("pruneOldTerminalWorkerRuns", () => {
  it("deletes ended rows past the window and keeps live ones whatever their age", () => {
    const old = "2020-01-01T00:00:00.000Z";
    spawn("agent:ended:1");
    spawn("agent:live:1");
    forceRow("agent:ended:1", { status: "done", endedAt: old, lastSeenAt: old, spawnedAt: old });
    forceRow("agent:live:1", { status: "running", endedAt: null, lastSeenAt: old, spawnedAt: old });

    const result = pruneOldTerminalWorkerRuns(30);

    expect(result.deleted).toBe(1);
    expect(getWorkerRunBySession("agent:live:1")).not.toBeNull();
    expect(getWorkerRunBySession("agent:ended:1")).toBeNull();
  });

  it("ages a row with no endedAt by its lastSeenAt, then its spawnedAt", () => {
    const old = "2020-01-01T00:00:00.000Z";
    spawn("agent:a:1");
    spawn("agent:b:1");
    forceRow("agent:a:1", { status: "cancelled", endedAt: null, lastSeenAt: old });
    forceRow("agent:b:1", { status: "cancelled", endedAt: null, lastSeenAt: null, spawnedAt: old });

    expect(pruneOldTerminalWorkerRuns(30).deleted).toBe(2);
  });

  it("clamps the retention window to at least a day, so 0 cannot wipe today's rows", () => {
    spawn("agent:w:1");
    forceRow("agent:w:1", { status: "done" });

    expect(pruneOldTerminalWorkerRuns(0).deleted).toBe(0);
    expect(pruneOldTerminalWorkerRuns(-5).deleted).toBe(0);
    expect(getWorkerRunBySession("agent:w:1")).not.toBeNull();
  });
});

describe("reapStaleWorkerRuns", () => {
  it("terminalises the carcasses a dead gateway process left behind (#112)", () => {
    const old = "2020-01-01T00:00:00.000Z";
    spawn("agent:spawning:1");
    spawn("agent:running:1");
    forceRow("agent:spawning:1", { status: "spawning", lastSeenAt: old });
    forceRow("agent:running:1", { status: "running", lastSeenAt: old });

    const result = reapStaleWorkerRuns();

    expect(result.reaped).toBe(2);
    for (const key of ["agent:spawning:1", "agent:running:1"]) {
      const row = getWorkerRunBySession(key)!;
      expect(row.status).toBe("stale_unknown");
      expect(row.endedAt).toBeTruthy();
      expect(row.error).toBe("reaped at gateway startup: the process that ran this worker is gone");
    }
  });

  it("leaves a row younger than the safety margin for the next sweep", () => {
    spawn("agent:fresh:1");
    expect(reapStaleWorkerRuns().reaped).toBe(0);
    expect(getWorkerRunBySession("agent:fresh:1")!.status).toBe("spawning");
  });

  it("reaps a row once it is older than the margin", () => {
    spawn("agent:w:1");
    forceRow("agent:w:1", { lastSeenAt: new Date(Date.now() - 5_000).toISOString() });

    expect(reapStaleWorkerRuns(60_000).reaped).toBe(0);
    expect(reapStaleWorkerRuns(1_000).reaped).toBe(1);
  });

  it("ages a row by lastSeenAt, then linkedAt, then spawnedAt", () => {
    const old = "2020-01-01T00:00:00.000Z";
    spawn("agent:a:1");
    spawn("agent:b:1");
    forceRow("agent:a:1", { lastSeenAt: null, linkedAt: old });
    forceRow("agent:b:1", { lastSeenAt: null, linkedAt: null, spawnedAt: old });

    expect(reapStaleWorkerRuns().reaped).toBe(2);
  });

  it.each(["done", "failed", "cancelled", "retired", "stale_unknown"] as WorkerRunStatus[])(
    "never touches an already-ended %s row",
    (status) => {
      spawn("agent:w:1");
      forceRow("agent:w:1", { status, lastSeenAt: "2020-01-01T00:00:00.000Z", error: null });

      expect(reapStaleWorkerRuns().reaped).toBe(0);
      expect(getWorkerRunBySession("agent:w:1")!.status).toBe(status);
    },
  );

  it("keeps an existing endedAt and error rather than overwriting the record", () => {
    const old = "2020-01-01T00:00:00.000Z";
    spawn("agent:w:1");
    forceRow("agent:w:1", {
      status: "running",
      lastSeenAt: old,
      endedAt: old,
      error: "the real reason",
    });

    reapStaleWorkerRuns();

    const row = getWorkerRunBySession("agent:w:1")!;
    expect(row.endedAt).toBe(old);
    expect(row.error).toBe("the real reason");
  });
});
