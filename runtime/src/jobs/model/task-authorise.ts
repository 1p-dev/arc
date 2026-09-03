// Lane discipline for task mutations.
//
// Each run has one coordinator (run.coordinatorSessionKey) and at most one
// worker linked per task (task.sessionKey). Only those two sessions are
// authorised to mutate a task. Any other session calling task_drop /
// task_complete / task_fail / task_log against a task that does not belong
// to its lane is the "two coordinators reaching into one run" bug shape
// (see job c2a0c2e6 -- coord-B from run #2 dropped tasks in run #1 as
// "superseded"). The check is server-side because skill prose is fragile
// and a coordinator that mis-reads a sibling run's task is a high-risk
// failure mode.
//
// Calls with an unknown caller (no ctxSessionKey wired through) are
// allowed -- the gateway-internal RPCs that lack a session context are
// trusted, and tightening that surface is a separate audit. Calls on runs
// with no coordinatorSessionKey set are allowed too (legacy / pre-fix
// rows). The guard fires only when we can prove a cross-lane intrusion.

import type { Run, Task } from "../../orchestration/types.js";
import { listRuns } from "../store/runs.js";

export interface AuthoriseResult {
  ok: boolean;
  reason?: string;
  run?: Run;
}

/**
 * Returns ok=true if the caller is authorised to mutate the given task.
 * Caller is authorised when their sessionKey matches EITHER the task's
 * run.coordinatorSessionKey OR the task's linked worker (task.sessionKey).
 *
 * Falls open when:
 *   - the caller's sessionKey is unknown (some tools don't thread context
 *     through; the gateway-internal callers are trusted)
 *   - the task's run has no coordinatorSessionKey (legacy / pre-fix row)
 * Both reduce to "we can't prove a violation"; the guard fires only when
 * the cross-lane intrusion is unambiguous.
 *
 * The caller passes the already-loaded task so the guard reuses the same
 * row the rest of the tool will mutate.
 */
export async function authoriseTaskMutation(
  task: Task,
  callerSessionKey: string | undefined,
): Promise<AuthoriseResult> {
  if (!callerSessionKey) {
    return { ok: true };
  }

  const runs = await listRuns(task.jobId);
  const run = runs.find((r) => r.id === task.runId);
  if (!run || !run.coordinatorSessionKey) {
    return { ok: true, run };
  }

  if (callerSessionKey === run.coordinatorSessionKey) {
    return { ok: true, run };
  }
  if (task.sessionKey && callerSessionKey === task.sessionKey) {
    return { ok: true, run };
  }

  return {
    ok: false,
    run,
    reason:
      `Cross-lane task mutation refused: caller session "${callerSessionKey}" is neither this run's coordinator ` +
      `("${run.coordinatorSessionKey}") nor this task's linked worker ("${task.sessionKey ?? "(none)"}"). ` +
      `Each run is owned by its own coordinator -- another coordinator on the same job must not touch tasks in this run.`,
  };
}

/**
 * Convenience: build the standard error-content payload tools return when
 * the guard rejects. Keeps the call-site one-liner inside each task tool.
 */
export function refusedContent(result: AuthoriseResult) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({ error: "not_authorised", message: result.reason }),
      },
    ],
  };
}

/**
 * Run-level companion to authoriseTaskMutation. Use for tools that
 * affect a run's task board without a specific task in hand --
 * `task_add` (creating a new task in the run) and `task_spawn_worker`
 * (which combines claim + spawn on a task already in the run).
 *
 * The caller is authorised to mutate a run iff their sessionKey
 * matches the run's coordinatorSessionKey. Workers don't manage the
 * board -- only the run's own coordinator does. Falls open on the
 * same conditions as authoriseTaskMutation: unknown caller (trusted),
 * or no coord recorded (legacy / pre-fix row).
 */
export async function authoriseRunMutation(
  jobId: string,
  runId: string,
  callerSessionKey: string | undefined,
): Promise<AuthoriseResult> {
  if (!callerSessionKey) {
    return { ok: true };
  }

  const runs = await listRuns(jobId);
  const run = runs.find((r) => r.id === runId);
  if (!run) {
    return {
      ok: false,
      reason: `Run ${runId} not found on job ${jobId}.`,
    };
  }
  if (!run.coordinatorSessionKey) {
    return { ok: true, run };
  }
  if (callerSessionKey === run.coordinatorSessionKey) {
    return { ok: true, run };
  }

  return {
    ok: false,
    run,
    reason:
      `Cross-lane run mutation refused: caller session "${callerSessionKey}" is not this run's coordinator ` +
      `("${run.coordinatorSessionKey}"). Each run is owned by its own coordinator -- another coordinator on ` +
      `the same job must not add tasks to this run or spawn workers under it.`,
  };
}
