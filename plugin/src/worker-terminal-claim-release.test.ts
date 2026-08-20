/**
 * #502: a worker that dies with a terminal model failure must release its task
 * claim immediately, with the true reason -- not sit `claimed` for fifteen
 * minutes and then be labelled "agent likely died".
 *
 * Failing-first. The customer's chain (v0.3.160, verified persisting on main):
 * workers died in seconds with ModelFallbackFailureError, the ledger recorded
 * the terminal failure, and nothing at the job layer consumed it. Two
 * consumers of `subagent_ended` exist -- the ledger hook and the silent-exit
 * reminder -- and neither touches the task board.
 *
 * These drive the real registry and the real ledger over an in-memory DB
 * through the plugin harness.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, getDb, setDbPathForTests } from "./db.js";
import { findClaimedTasksForSession } from "./registry.js";
import { getWorkerRunBySession, markWorkerEndedFromHook, recordWorkerSpawn } from "./worker-ledger.js";
import { classifyStuckClaim } from "./orchestrator.js";
import { releaseClaimsForTerminalWorker } from "./worker-terminal-release.js";

/** What the subagent_ended hook does, in order: ledger write, then release. */
async function endWorker(event: { targetSessionKey: string; runId?: string; outcome: string; error?: string }) {
  markWorkerEndedFromHook(event);
  return releaseClaimsForTerminalWorker({ workerSessionKey: event.targetSessionKey });
}

const JOB = "job-502";
const TASK = "task-502";
const WORKER_SESSION = "agent:worker:502";
const TERMINAL_ERROR =
  "ModelFallbackFailureError: All models failed (3): anthropic/claude-opus-4-8: rate_limit";

/** A claimed task owned by a worker session, as the spawn path leaves it. */
function arrangeClaimedTask(): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO jobs (id, title, description, status, createdAt, updatedAt)
     VALUES (?, 'job', 'desc', 'active', ?, ?)`,
  ).run(JOB, now, now);
  db.prepare(
    `INSERT INTO tasks (id, jobId, runId, title, description, status, assignedTo, createdBy, createdAt, claimedAt, sessionKey)
     VALUES (?, ?, 'run-502', 'do the thing', 'desc', 'claimed', 'worker', 'coordinator', ?, ?, ?)`,
  ).run(TASK, JOB, now, now, WORKER_SESSION);
  recordWorkerSpawn({
    jobId: JOB,
    runId: "run-502",
    taskId: TASK,
    agentId: "worker",
    workerSessionKey: WORKER_SESSION,
  });
}

beforeEach(() => {
  setDbPathForTests(":memory:");
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
});

describe("#502 worker terminal failure and the task claim", () => {
  it("the ledger records the terminal failure (this half already works)", async () => {
    arrangeClaimedTask();

    await endWorker({
      targetSessionKey: WORKER_SESSION,
      runId: "run-502",
      outcome: "error",
      error: TERMINAL_ERROR,
    });

    const run = getWorkerRunBySession(WORKER_SESSION);
    expect(run?.status).toBe("failed");
    expect(run?.error).toContain("ModelFallbackFailureError");
  });

  it("the claim is released, with the worker's true reason", async () => {
    arrangeClaimedTask();
    expect(findClaimedTasksForSession(WORKER_SESSION)).toHaveLength(1);

    await endWorker({
      targetSessionKey: WORKER_SESSION,
      runId: "run-502",
      outcome: "error",
      error: TERMINAL_ERROR,
    });

    // The defect: today the ledger knows and the task board does not, so the
    // task sits `claimed` until the fifteen-minute sweep mislabels it.
    expect(
      findClaimedTasksForSession(WORKER_SESSION),
      "a worker that ended terminally must not leave its task claimed",
    ).toHaveLength(0);

    const task = getDb().prepare(`SELECT status, result FROM tasks WHERE id = ?`).get(TASK) as {
      status: string;
      result: string | null;
    };
    expect(task.status).toBe("failed");
    // The TRUE reason, not a generic "agent likely died" written 15 minutes
    // later by a classifier that never saw the failure.
    expect(task.result ?? "").toContain("ModelFallbackFailureError");
  });

  it("a clean worker exit does NOT fail the task -- only terminal outcomes release", async () => {
    arrangeClaimedTask();

    await endWorker({ targetSessionKey: WORKER_SESSION, runId: "run-502", outcome: "ok" });

    // `ok` means the worker finished its turn; the task may legitimately still
    // be claimed (the worker reports completion through its own tools). This
    // is the guard against a fix that releases everything indiscriminately.
    expect(findClaimedTasksForSession(WORKER_SESSION)).toHaveLength(1);
  });
});

/**
 * (b) The sweep's classifier. The reason string is what reaches the coordinator
 * and the recovery ladder, so it is the observable worth pinning: a worker
 * whose ledger row is terminal must not be reported as "likely died".
 *
 * Pinned at the classifier's own inputs rather than by aging a job fifteen
 * minutes: the branch under test is the choice between two reasons, and
 * driving the whole sweep would test the clock, not the classification.
 */
describe("#502 the stale sweep tells the truth about how a worker ended", () => {
  // The REAL classifier, not a copy of it: a duplicated implementation would
  // pin the intent while letting the shipped branch drift away underneath.
  const classify = (sessionKey: string | undefined, mins: number) =>
    classifyStuckClaim({ workerSessionKey: sessionKey, mins }).reason;

  it("a recorded terminal failure is reported as such, with its error", () => {
    arrangeClaimedTask();
    markWorkerEndedFromHook({
      targetSessionKey: WORKER_SESSION,
      runId: "run-502",
      outcome: "error",
      error: TERMINAL_ERROR,
    });

    const classified = classifyStuckClaim({ workerSessionKey: WORKER_SESSION, mins: 15 });
    expect(classified.classification).toBe("worker-terminal-failure");
    const reason = classified.reason;
    expect(reason).toContain("after its worker ended");
    expect(reason).toContain("ModelFallbackFailureError");
    // The customer's complaint, in one assertion.
    expect(reason).not.toContain("likely died");
  });

  it("a worker that truly vanished still reads as likely died", () => {
    arrangeClaimedTask();
    // No ledger terminalisation: the process went away without a word, which
    // is the ONE case the old wording was right about.
    const reason = classify(WORKER_SESSION, 15);
    expect(reason).toContain("likely died");
  });
});
