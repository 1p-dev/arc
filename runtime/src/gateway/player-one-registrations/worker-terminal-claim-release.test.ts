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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAutoBumpPending, peekAutoBumpPending } from "../../agents/announce-suppression/auto-bump.js";
import { queuePendingChatAbortPersistence } from "../../agents/pi-embedded-runner/chat-abort-persistence.js";
import { __testing as abortRecordTesting } from "../../agents/session-abort-record.js";
import { resolveLifecycleOutcomeFromRunOutcome } from "../../agents/subagent-registry-completion.js";
import { createTaskCompleteTool } from "../../agents/tools/jobs/task-complete.js";
import { createTaskFailTool } from "../../agents/tools/jobs/task-fail.js";
import { __testing as wakeTesting } from "../../jobs/orchestrator/coordinator-wake.js";
import { classifyStuckClaim } from "../../jobs/orchestrator/orchestrator.js";
import { clearReleasedAttempts } from "../../jobs/orchestrator/task-attempt-terminal.js";
import {
  OPERATOR_STOP_RESULT,
  releaseClaimsForTerminalWorker,
} from "../../jobs/orchestrator/worker-terminal-release.js";
import { findClaimedTasksForSession } from "../../jobs/store/task-sessions.js";
import { getWorkerRunBySession, markWorkerEndedFromHook, recordWorkerSpawn } from "../../jobs/store/worker-ledger.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../player-one-db/orchestration-store.js";

/** What the subagent_ended hook does, in order: ledger write, then release. */
async function endWorker(event: { targetSessionKey: string; runId?: string; outcome: string; error?: string }) {
  markWorkerEndedFromHook(event);
  // Exactly what hooks/worker-ledger.ts hands it, including the hook's own
  // verdict -- which is the only witness when the ledger row is about an
  // earlier task.
  return releaseClaimsForTerminalWorker({
    workerSessionKey: event.targetSessionKey,
    hookOutcome: event.outcome,
    hookError: event.error,
  });
}

const JOB = "job-502";
const TASK = "task-502";
const WORKER_SESSION = "agent:worker:502";
const TERMINAL_ERROR = "ModelFallbackFailureError: All models failed (3): anthropic/claude-opus-4-8: rate_limit";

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
  // Both trackers are process-wide and these cases reuse one session key and
  // one task id, so a record left by an earlier case would answer for the next.
  abortRecordTesting.reset();
  wakeTesting.resetDeliveries();
  clearReleasedAttempts();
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
    classifyStuckClaim({ workerSessionKey: sessionKey, taskId: TASK, mins }).reason;

  it("a recorded terminal failure is reported as such, with its error", () => {
    arrangeClaimedTask();
    markWorkerEndedFromHook({
      targetSessionKey: WORKER_SESSION,
      runId: "run-502",
      outcome: "error",
      error: TERMINAL_ERROR,
    });

    const classified = classifyStuckClaim({ workerSessionKey: WORKER_SESSION, taskId: TASK, mins: 15 });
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

/**
 * Zendesk 2666. The ledger is keyed by SESSION and `workerSessionKey` is
 * UNIQUE, so a long-lived worker carries ONE row for every task it ever runs.
 * A self-claim does not spawn, so nothing re-points that row: on the live
 * tenant it still named a task from six days earlier.
 *
 * The classifier read that row and answered about the wrong task. These pin
 * both directions of the mistake -- a stale row must not supply a reason, and
 * a real one must still be read.
 */
describe("2666 a ledger row for a different task is not evidence about this claim", () => {
  const OLD_TASK = "task-2666-old";
  const NEW_TASK = "task-2666-new";
  const OLD_ERROR = "Structural mismatch discovered before any mutation";

  /**
   * The live shape: one session, a ledger row left over from an earlier task,
   * and a NEW task self-claimed by the same session. No second spawn, because
   * a self-claim never calls one -- which is exactly why the row goes stale.
   */
  function arrangeReusedWorker(previousOutcome: "error" | "ok"): void {
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO jobs (id, title, description, status, createdAt, updatedAt)
       VALUES (?, 'job', 'desc', 'active', ?, ?)`,
    ).run(JOB, now, now);
    for (const id of [OLD_TASK, NEW_TASK]) {
      db.prepare(
        `INSERT INTO tasks (id, jobId, runId, title, description, status, assignedTo, createdBy, createdAt, claimedAt, sessionKey)
         VALUES (?, ?, 'run-2666', 'do the thing', 'desc', 'claimed', 'worker', 'coordinator', ?, ?, ?)`,
      ).run(id, JOB, now, now, WORKER_SESSION);
    }
    recordWorkerSpawn({
      jobId: JOB,
      runId: "run-2666",
      taskId: OLD_TASK,
      agentId: "worker",
      workerSessionKey: WORKER_SESSION,
    });
    markWorkerEndedFromHook({
      targetSessionKey: WORKER_SESSION,
      runId: "run-2666",
      outcome: previousOutcome,
      error: previousOutcome === "error" ? OLD_ERROR : undefined,
    });
  }

  it("does not report the PREVIOUS task's error as this task's reason", () => {
    // The row is `failed` and carries a real error -- for another task. Before
    // the taskId check this returned worker-terminal-failure quoting it, so a
    // six-day-old failure was announced as the cause of today's stuck claim.
    arrangeReusedWorker("error");
    expect(getWorkerRunBySession(WORKER_SESSION)?.taskId).toBe(OLD_TASK);

    const classified = classifyStuckClaim({
      workerSessionKey: WORKER_SESSION,
      taskId: NEW_TASK,
      mins: 15,
    });

    expect(classified.classification).toBe("liveness-only");
    expect(classified.reason).not.toContain(OLD_ERROR);
  });

  it("still tells the truth about the task the row DOES belong to", () => {
    // The inversion. Narrowing to this claim must not blind the classifier to
    // a genuine terminal failure it is entitled to read.
    arrangeReusedWorker("error");

    const classified = classifyStuckClaim({
      workerSessionKey: WORKER_SESSION,
      taskId: OLD_TASK,
      mins: 15,
    });

    expect(classified.classification).toBe("worker-terminal-failure");
    expect(classified.reason).toContain(OLD_ERROR);
  });

  it("reads the live tenant's shape -- a terminal row from an earlier task -- as liveness-only", () => {
    // 2666 exactly: the row was `done`, left by a task that finished cleanly
    // ninety minutes earlier, and the sweep called the new claim a death.
    // Unchanged by this fix, and pinned so it stays deliberate rather than
    // accidental.
    arrangeReusedWorker("ok");

    const classified = classifyStuckClaim({
      workerSessionKey: WORKER_SESSION,
      taskId: NEW_TASK,
      mins: 15,
    });

    expect(classified.classification).toBe("liveness-only");
  });
});

/**
 * Zendesk 2666, the release half. The worker died on five 429s while holding a
 * claim, and released nothing: its ledger row was `done` from a task ninety
 * minutes earlier, so `markWorkerEndedFromHook` returned early on an already
 * terminal row and the release saw no failure. The task then sat `claimed` for
 * the full fifteen minutes and recovery guessed.
 *
 * The hook that fires IS the witness to this ending. It is trusted only where
 * the ledger row cannot speak for the claim in hand.
 */
describe("2666 a reused worker that dies still releases the task it held", () => {
  const OLD_TASK = "task-2666-rel-old";
  const NEW_TASK = "task-2666-rel-new";
  const THROTTLE_ERROR = "FailoverError: API rate limit reached. Please try again later.";

  /** One session, a terminal row from an earlier task, a newly self-claimed task. */
  function arrangeReusedWorker(): void {
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO jobs (id, title, description, status, createdAt, updatedAt)
       VALUES (?, 'job', 'desc', 'active', ?, ?)`,
    ).run(JOB, now, now);
    db.prepare(
      `INSERT INTO tasks (id, jobId, runId, title, description, status, assignedTo, createdBy, createdAt, claimedAt, sessionKey)
       VALUES (?, ?, 'run-2666', 'earlier work', 'desc', 'done', 'worker', 'coordinator', ?, ?, ?)`,
    ).run(OLD_TASK, JOB, now, now, WORKER_SESSION);
    db.prepare(
      `INSERT INTO tasks (id, jobId, runId, title, description, status, assignedTo, createdBy, createdAt, claimedAt, sessionKey)
       VALUES (?, ?, 'run-2666', 'the reconciliation', 'desc', 'claimed', 'worker', 'coordinator', ?, ?, ?)`,
    ).run(NEW_TASK, JOB, now, now, WORKER_SESSION);
    recordWorkerSpawn({
      jobId: JOB,
      runId: "run-2666",
      taskId: OLD_TASK,
      agentId: "worker",
      workerSessionKey: WORKER_SESSION,
    });
    // The earlier task finished cleanly, leaving the row terminal.
    markWorkerEndedFromHook({ targetSessionKey: WORKER_SESSION, runId: "run-2666", outcome: "ok" });
  }

  it("fails the claim with the hook's error when the ledger row is about an earlier task", async () => {
    arrangeReusedWorker();
    expect(getWorkerRunBySession(WORKER_SESSION)?.taskId).toBe(OLD_TASK);

    await endWorker({
      targetSessionKey: WORKER_SESSION,
      runId: "run-2666-b",
      outcome: "error",
      error: THROTTLE_ERROR,
    });

    const task = getDb().prepare(`SELECT status, result FROM tasks WHERE id = ?`).get(NEW_TASK) as {
      status: string;
      result: string | null;
    };
    expect(task.status).toBe("failed");
    expect(task.result ?? "").toContain("rate limit");
    expect(findClaimedTasksForSession(WORKER_SESSION)).toHaveLength(0);
  });

  it("a clean end still releases nothing, stale row or not", async () => {
    // The inversion that matters most: trusting the hook must not mean
    // trusting it to say "failed" when it said the opposite.
    arrangeReusedWorker();

    await endWorker({ targetSessionKey: WORKER_SESSION, runId: "run-2666-b", outcome: "ok" });

    expect(findClaimedTasksForSession(WORKER_SESSION)).toHaveLength(1);
  });

  it("a kill or reset still releases nothing -- those have their own paths", async () => {
    arrangeReusedWorker();

    await endWorker({ targetSessionKey: WORKER_SESSION, runId: "run-2666-b", outcome: "killed" });

    expect(findClaimedTasksForSession(WORKER_SESSION)).toHaveLength(1);
  });

  it("keeps the narrow contract when the row DOES describe the claim", async () => {
    // #502's rule, unchanged: a row about this very task decides on its own
    // status, and the hook does not get a vote.
    arrangeClaimedTask();

    await releaseClaimsForTerminalWorker({
      workerSessionKey: WORKER_SESSION,
      hookOutcome: "error",
      hookError: THROTTLE_ERROR,
    });

    // The row for TASK is `spawning`, not `failed`, so nothing is released even
    // though the hook claims a failure.
    expect(findClaimedTasksForSession(WORKER_SESSION)).toHaveLength(1);
  });
});

/**
 * The wake half of #502.
 *
 * `releaseClaimsForTerminalWorker` ends by waking the coordinator with the
 * TRUE reason, now, rather than leaving it to discover a mislabelled reset a
 * quarter of an hour later. For two releases it did not: the call passed
 * `event`/`deliver` where `wakeCoordinatorForTaskEvent` takes
 * `eventType`/`sessionInputDeliver`, with no `taskTitle` and no `logger`, and
 * an `as never` cast on the argument silenced all four type errors. At runtime
 * the wake took its "no session input" branch and dereferenced the logger it
 * was never given, so it threw before delivering anything, straight into the
 * caller's best-effort catch. The release landed; the coordinator waited for
 * the orchestrator's ~2-minute stale-active path instead of ~5 seconds --
 * exactly the delay the wake was added to remove. Issue #652.
 *
 * These were pinned as the defect first, then flipped here. They pass `deliver`
 * in, which proves the FUNCTION and not the wiring: the runtime's ledger hook
 * was the one caller that reached the release without one, and deploy 66 shipped
 * with the wake still silent. `jobs/orchestrator/worker-ledger-hooks.wiring.test.ts`
 * is the pin at that level.
 */
describe("#502 the coordinator wake on release", () => {
  const COORDINATOR = "agent:coordinator:502:run-502";

  function arrangeWithCoordinator(): void {
    arrangeClaimedTask();
    getDb()
      .prepare(
        `INSERT INTO runs (id, jobId, instruction, createdAt, status, "order", coordinatorSessionKey)
         VALUES ('run-502', ?, 'go', ?, 'active', 0, ?)`,
      )
      .run(JOB, new Date().toISOString(), COORDINATOR);
  }

  /** The wake schedules its delivery with setImmediate; let it land. */
  const settle = () => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));

  it("delivers the failure to the coordinator, with the worker's true reason", async () => {
    arrangeWithCoordinator();
    const sent: Array<{ sessionKey: string; input: { text: string } }> = [];
    const deliver = vi.fn(async (params: { sessionKey: string; input: { text: string } }) => {
      sent.push(params);
      return { deliveryId: "d", status: "queued" as const };
    });
    markWorkerEndedFromHook({
      targetSessionKey: WORKER_SESSION,
      runId: "run-502",
      outcome: "error",
      error: TERMINAL_ERROR,
    } as never);

    const released = await releaseClaimsForTerminalWorker({
      workerSessionKey: WORKER_SESSION,
      hookOutcome: "error",
      hookError: TERMINAL_ERROR,
      deliver,
    });
    await settle();

    expect(released).toEqual([{ jobId: JOB, taskId: TASK }]);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(sent[0].sessionKey).toBe(COORDINATOR);
    expect(sent[0].input.text).toContain("[[oc:task-event]]");
    expect(sent[0].input.text).toContain("ModelFallbackFailureError");
    // The failed-event guidance, so the coordinator walks the recovery ladder
    // rather than retrying straight back into the exhausted provider.
    expect(sent[0].input.text).toContain("Follow the recovery ladder");
  });

  it("suppresses the worker's run-end announce, so the coordinator is told once", async () => {
    arrangeWithCoordinator();
    clearAutoBumpPending(WORKER_SESSION);
    markWorkerEndedFromHook({
      targetSessionKey: WORKER_SESSION,
      runId: "run-502",
      outcome: "error",
      error: TERMINAL_ERROR,
    } as never);

    await releaseClaimsForTerminalWorker({
      workerSessionKey: WORKER_SESSION,
      hookOutcome: "error",
      hookError: TERMINAL_ERROR,
      deliver: vi.fn(async () => ({ deliveryId: "d", status: "queued" as const })),
    });

    expect(peekAutoBumpPending(WORKER_SESSION)).toBe(true);
  });

  it("does not wake anyone when nothing was released", async () => {
    // The control: the wake rides the release, so a worker that ended with no
    // claim to free must not nudge a coordinator about nothing.
    arrangeWithCoordinator();
    getDb().prepare(`UPDATE tasks SET status = 'done' WHERE id = ?`).run(TASK);
    const deliver = vi.fn(async () => ({ deliveryId: "d", status: "queued" as const }));

    const released = await releaseClaimsForTerminalWorker({
      workerSessionKey: WORKER_SESSION,
      hookOutcome: "error",
      hookError: TERMINAL_ERROR,
      deliver,
    });
    await settle();

    expect(released).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
  });
});

/**
 * A3 (0.3.206). Two workers the operator stopped by hand on 2026-09-07 were
 * released as "Worker ended without reporting", and the coordinator read them
 * as an early-exit pattern and saved a memory note about it. Nothing in the
 * `subagent_ended` hook could have told it otherwise: a stopped worker and a
 * worker that died quietly end identically there.
 *
 * The gateway does know -- it aborted the run with a structured reason -- so
 * the stop is recorded at the point it is queued and read here. These drive
 * the REAL gateway writer (`queuePendingChatAbortPersistence`), not a stand-in
 * for it, because the wiring between the two is the half that was missing.
 */
describe("A3 an operator stop is not a worker fault", () => {
  const COORDINATOR = "agent:coordinator:502:run-502";
  const RUN_ID = "run-that-was-stopped";

  function arrangeWithCoordinator(): void {
    arrangeClaimedTask();
    getDb()
      .prepare(
        `INSERT INTO runs (id, jobId, instruction, createdAt, status, "order", coordinatorSessionKey)
         VALUES ('run-502', ?, 'go', ?, 'active', 0, ?)`,
      )
      .run(JOB, new Date().toISOString(), COORDINATOR);
  }

  /** Exactly what chat.abort queues before it aborts the controller. */
  function operatorStops(reason: "user_stop" | "stop_command"): void {
    queuePendingChatAbortPersistence({
      runId: RUN_ID,
      sessionId: RUN_ID,
      sessionKey: WORKER_SESSION,
      abortOrigin: reason === "user_stop" ? "rpc" : "stop-command",
      abortReason: reason,
    });
  }

  const settle = () => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));

  function deliverSpy() {
    const sent: Array<{ sessionKey: string; input: { text: string } }> = [];
    const fn = vi.fn(async (params: { sessionKey: string; input: { text: string } }) => {
      sent.push(params);
      return { deliveryId: "d", status: "queued" as const };
    });
    return { fn, sent };
  }

  it("releases a stopped worker's claim as an operator stop, not a silent exit", async () => {
    arrangeWithCoordinator();
    operatorStops("user_stop");

    await endWorker({
      targetSessionKey: WORKER_SESSION,
      runId: "run-502",
      outcome: "error",
      error: "subagent-complete",
    });

    const task = getDb().prepare(`SELECT status, result FROM tasks WHERE id = ?`).get(TASK) as {
      status: string;
      result: string | null;
    };
    // Still `failed`: the work did not get done, and the board must say so.
    expect(task.status).toBe("failed");
    expect(task.result).toBe(OPERATOR_STOP_RESULT);
    expect(task.result ?? "").not.toContain("ended without reporting");
  });

  // The review of the operator's Stop, must-fix 2: the registry now records an
  // operator's Stop as `stopped`, and the hook outcome it maps to is the one
  // Jobs reads. As `killed` it read as the coordinator's own kill and the task
  // stayed claimed. Driven through the real mapping, not a hard-coded outcome.
  it.each(["user_stop", "stop_command"] as const)(
    "releases the claim as an operator stop from the outcome the registry gives a %s",
    async (reason) => {
      arrangeWithCoordinator();
      operatorStops(reason);

      await endWorker({
        targetSessionKey: WORKER_SESSION,
        runId: "run-502",
        outcome: resolveLifecycleOutcomeFromRunOutcome({ status: "stopped" }),
      });

      const task = getDb().prepare(`SELECT status, result FROM tasks WHERE id = ?`).get(TASK) as {
        status: string;
        result: string | null;
      };
      expect(findClaimedTasksForSession(WORKER_SESSION)).toHaveLength(0);
      expect(task).toEqual({ status: "failed", result: OPERATOR_STOP_RESULT });
    },
  );

  it("reads a /stop command the same way as the Stop button", async () => {
    arrangeWithCoordinator();
    operatorStops("stop_command");

    await endWorker({ targetSessionKey: WORKER_SESSION, runId: "run-502", outcome: "error" });

    const task = getDb().prepare(`SELECT result FROM tasks WHERE id = ?`).get(TASK) as { result: string | null };
    expect(task.result).toBe(OPERATOR_STOP_RESULT);
  });

  it("tells the coordinator the cause in a field, and not to walk the ladder", async () => {
    arrangeWithCoordinator();
    operatorStops("user_stop");
    markWorkerEndedFromHook({
      targetSessionKey: WORKER_SESSION,
      runId: "run-502",
      outcome: "error",
      error: "subagent-complete",
    } as never);
    const deliver = deliverSpy();

    await releaseClaimsForTerminalWorker({
      workerSessionKey: WORKER_SESSION,
      hookOutcome: "error",
      hookError: "subagent-complete",
      deliver: deliver.fn,
    });
    await settle();

    const text = deliver.sent[0].input.text;
    const payload = JSON.parse(text.slice(text.indexOf("{"), text.indexOf("\n\n")));
    // The machine-readable half: a coordinator branches on this rather than
    // parsing the sentence.
    expect(payload.taskReason).toBe("operator_stop");
    expect(payload.reason).toBe(OPERATOR_STOP_RESULT);
    expect(text).toContain("the operator stopped its worker");
    expect(text).not.toContain("Follow the recovery ladder");
  });

  it("keeps the old wording for a worker that really did end without reporting", async () => {
    // The control. Without it the fix would just relabel every terminal
    // ending as the operator's doing, which is the same defect inverted.
    arrangeWithCoordinator();

    await endWorker({
      targetSessionKey: WORKER_SESSION,
      runId: "run-502",
      outcome: "error",
      error: TERMINAL_ERROR,
    });

    const task = getDb().prepare(`SELECT result FROM tasks WHERE id = ?`).get(TASK) as { result: string | null };
    expect(task.result ?? "").toContain("Worker ended without reporting");
    expect(task.result ?? "").toContain("ModelFallbackFailureError");
  });

  it("does not carry a stop over to the session's next ending", async () => {
    // The record answers for the ending that FOLLOWS the stop. A worker
    // resumed after one and then dying on its own is a worker fault again.
    arrangeWithCoordinator();
    operatorStops("user_stop");

    await endWorker({ targetSessionKey: WORKER_SESSION, runId: "run-502", outcome: "error", error: TERMINAL_ERROR });
    getDb().prepare(`UPDATE tasks SET status = 'claimed', result = NULL WHERE id = ?`).run(TASK);

    await endWorker({ targetSessionKey: WORKER_SESSION, runId: "run-502", outcome: "error", error: TERMINAL_ERROR });

    const task = getDb().prepare(`SELECT result FROM tasks WHERE id = ?`).get(TASK) as { result: string | null };
    expect(task.result ?? "").toContain("Worker ended without reporting");
  });

  /**
   * Finding 4 of the 0.3.206 integration probe, live on mai. At 21:24:49Z the
   * release wrote `Worker stopped by the operator.`; at 21:24:56Z the same
   * worker's turn -- which survived the exec SIGTERM by seven seconds -- called
   * a task tool and the durable row became "`sleep 90` was aborted by SIGTERM
   * before completion". The coordinator's notice was fine (the wake dedupe
   * caught the repeat); the board was not, and it read as a worker fault for an
   * ending nobody's code caused.
   */
  describe("a late report from the stopped attempt", () => {
    async function releaseByOperatorStop(): Promise<void> {
      arrangeWithCoordinator();
      operatorStops("user_stop");
      await endWorker({
        targetSessionKey: WORKER_SESSION,
        runId: "run-502",
        outcome: "error",
        error: "subagent-complete",
      });
      const task = getDb().prepare(`SELECT result FROM tasks WHERE id = ?`).get(TASK) as { result: string | null };
      expect(task.result).toBe(OPERATOR_STOP_RESULT);
    }

    function taskResult(): { status: string; result: string | null } {
      return getDb().prepare(`SELECT status, result FROM tasks WHERE id = ?`).get(TASK) as {
        status: string;
        result: string | null;
      };
    }

    function answerOf(response: { content: Array<{ text?: string }> }): Record<string, unknown> {
      return JSON.parse(response.content[0]?.text ?? "{}") as Record<string, unknown>;
    }

    it("refuses a late task_fail, names the stop, and keeps the released result", async () => {
      await releaseByOperatorStop();
      const deliver = deliverSpy();

      const answer = answerOf(
        (await createTaskFailTool("worker", WORKER_SESSION, deliver.fn).execute("late-fail", {
          taskId: TASK,
          jobId: JOB,
          reason: "`sleep 90` was aborted by SIGTERM before completion.",
        })) as { content: Array<{ text?: string }> },
      );

      expect(answer.error).toBe("operator_stop");
      expect(String(answer.message)).toContain("the operator stopped its worker");
      expect(taskResult()).toEqual({ status: "failed", result: OPERATOR_STOP_RESULT });
      // The release already told the coordinator. A second notice for the same
      // ending is what made one read a repeat as a loop signal.
      expect(deliver.fn).not.toHaveBeenCalled();
    });

    it("refuses a late task_complete for the same reason, not as a status error", async () => {
      await releaseByOperatorStop();
      const deliver = deliverSpy();

      const answer = answerOf(
        (await createTaskCompleteTool(WORKER_SESSION, deliver.fn).execute("late-complete", {
          taskId: TASK,
          jobId: JOB,
          result: "Finished after the stop.",
        })) as { content: Array<{ text?: string }> },
      );

      // "invalid_status" is true and useless: it says nothing about who ended
      // the run or why the work is not the worker's to answer for.
      expect(answer.error).toBe("operator_stop");
      expect(taskResult()).toEqual({ status: "failed", result: OPERATOR_STOP_RESULT });
      expect(deliver.fn).not.toHaveBeenCalled();
    });

    it("still takes a late report after a release that was NOT an operator stop", async () => {
      // The control. A worker that died on its own and then manages to report
      // is telling the board something it did not have; only a stop closes the
      // attempt to its own worker.
      arrangeWithCoordinator();
      await endWorker({
        targetSessionKey: WORKER_SESSION,
        runId: "run-502",
        outcome: "error",
        error: TERMINAL_ERROR,
      });
      expect(taskResult().result ?? "").toContain("Worker ended without reporting");

      await createTaskFailTool("worker", WORKER_SESSION, deliverSpy().fn).execute("late-fail-2", {
        taskId: TASK,
        jobId: JOB,
        reason: "the real reason, reported late",
      });

      expect(taskResult().result).toBe("the real reason, reported late");
    });

    it("takes a report from the NEXT attempt at the same task", async () => {
      // The key is the attempt, not the session or the task: once the
      // coordinator hands the work out again, the new claim reports normally.
      await releaseByOperatorStop();
      getDb()
        .prepare(`UPDATE tasks SET status = 'claimed', claimedAt = ?, result = NULL WHERE id = ?`)
        .run(new Date(Date.now() + 60_000).toISOString(), TASK);

      await createTaskFailTool("worker", WORKER_SESSION, deliverSpy().fn).execute("next-attempt-fail", {
        taskId: TASK,
        jobId: JOB,
        reason: "the second attempt genuinely failed",
      });

      expect(taskResult().result).toBe("the second attempt genuinely failed");
    });
  });
});
