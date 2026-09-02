// Characterisation pins for the untested half of job-safety (chunk 15
// series 2).
//
// platform-tests/unit/job-safety.test.ts covers resolveMaxResumeAttempts,
// resumeBudgetExhausted and classifyTerminal's run/task matrix, and
// platform-tests/unit/clear-operator-attention.test.ts covers clearOperatorAttention.
// Three exports had none: clearTerminalNotifications (the stamps a REACTIVATED
// job must lose, plus the generation bump that makes its next callback a new
// idempotency key), deriveRunStatus (the display status the coordinator and
// the UI both read), and hasPendingOperatorWork.

import { describe, expect, it } from "vitest";
import type { Job, Run, Task } from "../../orchestration/types.js";
import {
  clearOperatorAttention,
  clearTerminalNotifications,
  deriveRunStatus,
  hasPendingOperatorWork,
} from "./safety.js";

const T = "2026-08-01T00:00:00.000Z";

function run(over: Partial<Run> = {}): Run {
  return {
    id: "r1",
    jobId: "j1",
    instruction: "go",
    createdAt: T,
    status: "active",
    tasks: [],
    dependsOn: [],
    order: 0,
    ...over,
  };
}

function task(over: Partial<Task> = {}): Task {
  return {
    id: "t1",
    jobId: "j1",
    runId: "r1",
    title: "T",
    description: "d",
    status: "pending",
    dependsOn: [],
    createdBy: "c",
    createdAt: T,
    ...over,
  };
}

function job(orchestrator?: Job["orchestrator"]): Job {
  return {
    id: "j1",
    title: "T",
    description: "d",
    status: "active",
    createdAt: T,
    updatedAt: T,
    workspaces: [],
    team: {
      coordinator: { agentId: "c", role: "coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [],
    orchestrator,
  };
}

describe("clearTerminalNotifications", () => {
  it("clears every terminal stamp so a resumed job can announce its next ending", () => {
    const cleared = clearTerminalNotifications({
      completionNotifiedAt: T,
      cancellationNotifiedAt: T,
      completionNotifyAbandonedAt: T,
      cancellationNotifyAbandonedAt: T,
      notifyAbandonedReason: "chat deleted",
    });

    expect(cleared.completionNotifiedAt).toBeUndefined();
    expect(cleared.cancellationNotifiedAt).toBeUndefined();
    expect(cleared.completionNotifyAbandonedAt).toBeUndefined();
    expect(cleared.cancellationNotifyAbandonedAt).toBeUndefined();
    expect(cleared.notifyAbandonedReason).toBeUndefined();
  });

  it("bumps the notify generation, because clearing the stamps alone is not enough", () => {
    // The durable session-input queue keeps delivery receipts for 90 days, so a
    // re-sent callback with the old idempotency key is discarded as a duplicate
    // and the operator is never told. Job 9599bdc9, 2026-08-13.
    expect(clearTerminalNotifications({ notifyGeneration: 2 }).notifyGeneration).toBe(3);
    expect(clearTerminalNotifications({}).notifyGeneration).toBe(1);
    expect(clearTerminalNotifications(undefined).notifyGeneration).toBe(1);
  });

  it("preserves every unrelated orchestrator field, attention flags included", () => {
    const cleared = clearTerminalNotifications({
      completionNotifiedAt: T,
      resumeAttempts: 4,
      needsResume: true,
      needsResumeReason: "operator answered",
      pendingReview: { summary: "s", questions: [], requestedAt: T },
      bailedOutAt: T,
    });

    expect(cleared.resumeAttempts).toBe(4);
    expect(cleared.needsResume).toBe(true);
    expect(cleared.needsResumeReason).toBe("operator answered");
    expect(cleared.pendingReview).toEqual({ summary: "s", questions: [], requestedAt: T });
    expect(cleared.bailedOutAt).toBe(T);
  });

  it("is the mirror image of clearOperatorAttention, which keeps the stamps", () => {
    // The pair is deliberate: a terminal transition clears attention and KEEPS
    // the stamps (so a completed job does not re-announce on every sweep); a
    // reactivation clears the stamps and keeps everything else.
    const attention = clearOperatorAttention({ completionNotifiedAt: T, needsResume: true });
    expect(attention.completionNotifiedAt).toBe(T);
    expect(attention.needsResume).toBe(false);
  });
});

describe("deriveRunStatus", () => {
  it("keeps a planned run planned whatever its board says", () => {
    expect(deriveRunStatus(run({ status: "planned" }), [task({ status: "done" })])).toBe("planned");
  });

  it("reads the board, not the stored status, once the run has tasks", () => {
    expect(deriveRunStatus(run({ status: "active" }), [task({ status: "done" })])).toBe("done");
    expect(deriveRunStatus(run({ status: "done" }), [task({ status: "claimed" })])).toBe("active");
  });

  it.each(["planning", "approved", "claimed"] as const)(
    "is active while any task is %s, even beside a failure",
    (status) => {
      expect(
        deriveRunStatus(run(), [task({ id: "a", status }), task({ id: "b", status: "failed" })]),
      ).toBe("active");
    },
  );

  it("is failed when a task failed and nothing is still moving", () => {
    expect(
      deriveRunStatus(run(), [
        task({ id: "a", status: "done" }),
        task({ id: "b", status: "failed" }),
      ]),
    ).toBe("failed");
  });

  it("is cancelled only when EVERY task is cancelled", () => {
    expect(
      deriveRunStatus(run(), [
        task({ id: "a", status: "cancelled" }),
        task({ id: "b", status: "cancelled" }),
      ]),
    ).toBe("cancelled");
    expect(
      deriveRunStatus(run(), [
        task({ id: "a", status: "cancelled" }),
        task({ id: "b", status: "done" }),
      ]),
    ).toBe("pending");
  });

  it("is pending for a board of dropped work", () => {
    expect(deriveRunStatus(run(), [task({ status: "dropped" })])).toBe("pending");
  });

  it("counts only this run's tasks", () => {
    expect(
      deriveRunStatus(run({ id: "r1" }), [
        task({ id: "mine", runId: "r1", status: "done" }),
        task({ id: "theirs", runId: "r2", status: "claimed" }),
      ]),
    ).toBe("done");
  });

  it.each([
    ["active", "active"],
    ["done", "done"],
    ["failed", "failed"],
    ["cancelled", "cancelled"],
    ["pending", "pending"],
  ] as const)("falls back to the stored status (%s) on an empty board", (stored, expected) => {
    expect(deriveRunStatus(run({ status: stored }), [])).toBe(expected);
  });
});

describe("hasPendingOperatorWork", () => {
  it("is true while a review is pending or a resume is owed", () => {
    expect(
      hasPendingOperatorWork(
        job({ pendingReview: { summary: "s", questions: [], requestedAt: T } }),
      ),
    ).toBe(true);
    expect(hasPendingOperatorWork(job({ needsResume: true }))).toBe(true);
  });

  it("is false for a job with no orchestrator state, or with the flags down", () => {
    expect(hasPendingOperatorWork(job())).toBe(false);
    expect(hasPendingOperatorWork(job({ needsResume: false }))).toBe(false);
  });

  it("ignores the other attention flags -- those are not RESUMABLE work", () => {
    // bailedOutAt / needsOperatorAt make a job "needs attention"; only a
    // pending review or an owed resume means durable work is still queued.
    expect(hasPendingOperatorWork(job({ bailedOutAt: T, needsOperatorAt: T }))).toBe(false);
  });
});
