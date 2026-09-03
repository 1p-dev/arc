// Actionable status rejections for the plan-approval lifecycle (#371).
//
// Background. Every other gate in the task lifecycle names the next tool when
// it refuses: `claimTaskInternal` answers a pending task in a planApproval job
// with "Use task_submit_plan first", a blocked claim lists `waitingOn`, and the
// Flowdown pre-flight gates all end in "return to the build chat". The three
// plan-lifecycle tools were the exception -- they stated the current status and
// stopped, leaving the caller with a refusal and no route.
//
// That dead end stalled a real job (issue #371, instance tenant.example.com, v0.3.142).
// The chain:
//
//   1. planApproval job. The coordinator dispatches a pending task, gets
//      `plan_required` -> "Use task_submit_plan first", and learns that reflex.
//   2. Plan submitted and approved; the task reaches `approved`, is dispatched,
//      and the worker goes stale while holding the claim.
//   3. The orchestrator's stuck-claimed scan resets it. Because the plan was
//      approved and the task was not in `planning`, `resetTask` returns it to
//      `approved` -- see orchestrator.ts.
//   4. The recovered coordinator applies the only planApproval instruction it
//      ever received and calls `task_submit_plan` again. It gets back
//      `Task is "approved"; only pending tasks can have plans submitted.`
//      and has nowhere to go. The job was cancelled after three resume attempts.
//
// The refusal in step 4 is CORRECT: re-submitting a plan on an approved task
// would silently discard the operator's approval, so the fix is to route, not
// to permit. This module owns that routing in one place rather than repeating a
// bespoke sentence in each tool, so the three tools cannot drift apart and the
// table is testable as a pure function (context in, decision out).

import type { Task } from "../../orchestration/types.js";

export type TaskStatus = Task["status"];

/** The three tools that gate on task status for plan review. */
export type PlanLifecycleAction = "submit" | "approve" | "reject";

export interface PlanLifecycleRejection {
  error: "invalid_status";
  /** Human-readable refusal that always names the recovering action. */
  message: string;
  /** The status that caused the refusal, so callers need no second lookup. */
  taskStatus: TaskStatus;
  /**
   * The tool the caller should reach for instead, or null when the task is
   * terminal and no lifecycle action applies. Machine-readable so a coordinator
   * (or the UI) can route without parsing prose.
   */
  nextAction: string | null;
}

const TOOL_FOR_ACTION: Record<PlanLifecycleAction, string> = {
  submit: "task_submit_plan",
  approve: "task_approve_plan",
  reject: "task_reject_plan",
};

/**
 * Why the task is not in the required status, and what to do about it.
 *
 * `submit` requires `pending`; `approve` and `reject` require `planning`. The
 * guidance is keyed on the ACTUAL status because that is what tells the caller
 * where in the lifecycle the task really sits.
 */
function guidanceFor(action: PlanLifecycleAction, status: TaskStatus): { reason: string; next: string | null } {
  switch (status) {
    case "pending":
      // Only reachable for approve/reject: nothing has been submitted yet.
      return {
        reason: "no plan has been submitted for it yet",
        next: "task_submit_plan",
      };

    case "planning":
      // Only reachable for submit: a plan is already in review.
      return {
        reason: "a plan is already submitted and waiting on review",
        next: "task_approve_plan",
      };

    case "approved":
      // The #371 case. The plan cleared review, so the task is ready to run.
      return {
        reason:
          "its plan has already been approved, so the task is cleared to run. " +
          "Approval is not re-entrant -- submitting another plan would discard the approval on record",
        next: "task_spawn_worker",
      };

    case "claimed":
      return {
        reason: "it is already claimed and a worker is on it",
        next: "worker_list",
      };

    case "failed":
      return {
        reason: "it has failed, so its state must be reset before any further planning",
        next: "task_retry",
      };

    case "done":
    case "dropped":
    case "cancelled":
      return {
        reason: `it is terminal ("${status}") and no longer part of the active board`,
        next: null,
      };

    default: {
      // Exhaustiveness guard: a new status must decide its own routing here
      // rather than silently falling back to a dead end.
      const _never: never = status;
      return { reason: `it is in "${String(_never)}" status`, next: null };
    }
  }
}

/**
 * Build the refusal a plan-lifecycle tool returns when the task is in the wrong
 * status. Always names a recovering action (or says plainly that none applies).
 */
export function planLifecycleRejection(action: PlanLifecycleAction, status: TaskStatus): PlanLifecycleRejection {
  const { reason, next } = guidanceFor(action, status);
  const tool = TOOL_FOR_ACTION[action];

  const route =
    next === "task_spawn_worker"
      ? "Dispatch it with `task_spawn_worker`; a worker resuming the task calls `task_claim` instead."
      : next === "worker_list"
        ? "Check the worker with `worker_list({ jobId, runId, includeTerminal: true })` and steer it with `teammate`; use `task_retry` only if the task must be reset."
        : next === "task_approve_plan"
          ? "Review it with `task_approve_plan` or `task_reject_plan`."
          : next === "task_submit_plan"
            ? "Submit a plan with `task_submit_plan` first."
            : next === "task_retry"
              ? "Reset it with `task_retry`, then dispatch it again."
              : "Add a new task with `task_add` if more work is needed.";

  return {
    error: "invalid_status",
    message: `Task is "${status}", so ${tool} does not apply: ${reason}. ${route}`,
    taskStatus: status,
    nextAction: next,
  };
}
