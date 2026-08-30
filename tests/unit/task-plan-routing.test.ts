/**
 * Plan-lifecycle routing (chunk 19 pin, written before the module moves).
 *
 * #371: `task_submit_plan` on an approved task refused with the status and
 * nothing else, and the coordinator -- which had been taught "pending means
 * submit a plan" -- had nowhere to go. The job was cancelled after three
 * resume attempts. The refusal is correct; the dead end was the defect, so
 * this table owns the route out for every status and both machine-readable and
 * prose halves are contract. The exhaustive matrix is the point: a new task
 * status must decide its own routing rather than fall into a dead end.
 */

import { describe, expect, it } from "vitest";

import {
  planLifecycleRejection,
  type PlanLifecycleAction,
} from "../../plugin/src/tools/task-plan-routing.js";
import type { Task } from "easy/plugin-sdk/easy-orchestration";

const STATUSES: Task["status"][] = [
  "pending",
  "planning",
  "approved",
  "claimed",
  "done",
  "failed",
  "dropped",
  "cancelled",
];
const ACTIONS: PlanLifecycleAction[] = ["submit", "approve", "reject"];

describe("planLifecycleRejection", () => {
  it("names the refusing tool, the status and a route for every action/status pair", () => {
    for (const action of ACTIONS) {
      for (const status of STATUSES) {
        const rejection = planLifecycleRejection(action, status);
        expect(rejection.error).toBe("invalid_status");
        expect(rejection.taskStatus).toBe(status);
        expect(rejection.message).toContain(`Task is "${status}"`);
        expect(rejection.message).toContain(`task_${action}_plan`);
        // Every message ends in an instruction, never in the bare status.
        expect(rejection.message.length).toBeGreaterThan(40);
      }
    }
  });

  it("routes the #371 case: an approved task is dispatched, not re-planned", () => {
    const rejection = planLifecycleRejection("submit", "approved");
    expect(rejection.nextAction).toBe("task_spawn_worker");
    expect(rejection.message).toContain("Approval is not re-entrant");
    expect(rejection.message).toContain("`task_spawn_worker`");
    expect(rejection.message).toContain("`task_claim`");
  });

  it("routes a pending task to submission", () => {
    for (const action of ["approve", "reject"] as const) {
      const rejection = planLifecycleRejection(action, "pending");
      expect(rejection.nextAction).toBe("task_submit_plan");
      expect(rejection.message).toContain("Submit a plan with `task_submit_plan` first.");
    }
  });

  it("routes a task already in review to the reviewer", () => {
    const rejection = planLifecycleRejection("submit", "planning");
    expect(rejection.nextAction).toBe("task_approve_plan");
    expect(rejection.message).toContain("Review it with `task_approve_plan` or `task_reject_plan`.");
  });

  it("routes a claimed task to steering, not to a reset", () => {
    const rejection = planLifecycleRejection("approve", "claimed");
    expect(rejection.nextAction).toBe("worker_list");
    expect(rejection.message).toContain("worker_list({ jobId, runId, includeTerminal: true })");
    expect(rejection.message).toContain("use `task_retry` only if the task must be reset");
  });

  it("routes a failed task through a reset", () => {
    const rejection = planLifecycleRejection("submit", "failed");
    expect(rejection.nextAction).toBe("task_retry");
    expect(rejection.message).toContain("Reset it with `task_retry`, then dispatch it again.");
  });

  it("says plainly that a terminal task has no lifecycle action left", () => {
    for (const status of ["done", "dropped", "cancelled"] as const) {
      const rejection = planLifecycleRejection("reject", status);
      expect(rejection.nextAction).toBeNull();
      expect(rejection.message).toContain(`it is terminal ("${status}")`);
      expect(rejection.message).toContain("Add a new task with `task_add` if more work is needed.");
    }
  });

  it("never leaves the caller without a route or a plain refusal", () => {
    for (const action of ACTIONS) {
      for (const status of STATUSES) {
        const { nextAction, message } = planLifecycleRejection(action, status);
        if (nextAction === null) {
          expect(message).toContain("no longer part of the active board");
        } else {
          // The route always names the tool it routes to, inside backticks.
          expect(message).toContain(`\`${nextAction}`);
        }
      }
    }
  });
});
