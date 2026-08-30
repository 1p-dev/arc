// Coordinator wake-on-task-event.
//
// Background: task_complete / task_fail / task_drop are tool calls that
// update the DB synchronously, but the coordinator only learns about the
// transition via EasyClaw's announce flow, which fires when the WORKER's
// run ends -- not when the tool call is made. Workers routinely keep
// running for tens of seconds (or minutes) after task_complete to update
// plan.md, emit summary text, etc. The announce also retries on transient
// failures (5s + 10s + 20s = up to 35s) before giving up; if it gives up
// the coordinator only finds out via the orchestrator's stale-active
// fallback (~90s grace + 30s tick = ~2min).
//
// Live measurement on job 168b573d (2026-05-21): task_complete at
// 23:20:18, no coordinator action until the orchestrator's stale-active
// nudge at 23:22:18 -- 2 minutes of dead time. With multiple sequential
// tasks per job, this dead time stacks.
//
// Fix: when a task lifecycle tool is called, fire an IMMEDIATE
// [[oc:task-event]] continuation into the coordinator's session.
// Bypasses the worker's run-end timing and the announce retry budget.
// Marks the worker's auto-bump pending too, so the eventual run-end
// announce gets suppressed and the coordinator doesn't get double-
// notified.
//
// Idempotency: each call schedules one nudge. Multiple tasks completing
// close together each get their own nudge; the coordinator serialises
// them as separate user turns on the session. No batching -- the cost
// of a duplicate nudge is one extra turn, the cost of a missed nudge
// is another 2-minute orchestrator timeout.

import { randomUUID } from "node:crypto";

import { listRuns } from "../store/runs.js";
import { listTasks } from "../store/tasks.js";
import { markAutoBumpPending } from "../../agents/announce-suppression/auto-bump.js";
import { type TaggedLogger } from "../../logging/tagged-log.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { getWorkerRunBySession } from "../store/worker-ledger.js";

export const TASK_EVENT_MARKER = "[[oc:task-event]]";

type TaskEventType = "completed" | "failed" | "dropped";

export type SessionInputDeliverFn = (params: {
  sessionKey: string;
  idempotencyKey: string;
  input: {
    kind: "user";
    text: string;
    inputProvenance?: InputProvenance;
    teamChat?: {
      record: {
        threadId: string;
        replyId?: string;
        replyTo?: string[];
        fromAgentId: string;
        fromSessionKey: string;
        toAgentId: string;
        toSessionKey?: string;
        deliveryMode: "wake" | "next-turn";
        direction: "incoming" | "outgoing" | "notice";
        runId?: string;
        jobId?: string;
        taskId?: string;
      };
      captureReply?: boolean;
      runId?: string;
    };
  };
}) => Promise<{
  deliveryId: string;
  status: "queued" | "duplicate" | "processed" | "dropped";
}>;

function agentIdFromSessionKey(sessionKey: string | null | undefined, fallback: string): string {
  const match = sessionKey?.match(/^agent:([^:]+):/);
  return match?.[1] || fallback;
}

/**
 * Find the session to wake about a task. Tasks carry `runId`; runs carry
 * `coordinatorSessionKey`. Returns null when there is genuinely nobody --
 * the caller treats null as "no one to wake, skip".
 *
 * The run's own key is preferred, and outlives any one dispatcher. But a run
 * created by `run_create` that has never taken a prompt-synced turn has no
 * key at all, and until this fallback existed the wake went nowhere: verify-67
 * watched a worker die under `agent:coordinator:v67c` and the dispatching
 * session was told nothing, with only `coord-wake-no-coordinator` in the log
 * to show for it. The worker ledger has recorded the dispatching session at
 * spawn since #502, so this is a second look at state that is already there,
 * not a guess -- and it is only consulted when the run names nobody.
 */
async function findCoordinatorSessionForTask(
  jobId: string,
  taskId: string,
  workerSessionKey?: string | null,
): Promise<string | null> {
  const tasks = await listTasks(jobId);
  const task = tasks.find((t) => t.id === taskId);
  if (!task || !task.runId) return null;
  const runs = await listRuns(jobId);
  const run = runs.find((r) => r.id === task.runId);
  if (run?.coordinatorSessionKey) return run.coordinatorSessionKey;
  const worker = workerSessionKey?.trim();
  return worker ? (getWorkerRunBySession(worker)?.coordinatorSessionKey ?? null) : null;
}

function buildEventMessage(input: {
  eventType: TaskEventType;
  taskId: string;
  jobId: string;
  taskTitle: string;
  reason?: string;
}): string {
  const { eventType, taskId, jobId, taskTitle, reason } = input;
  const payload = JSON.stringify({
    type: eventType,
    taskId,
    jobId,
    taskTitle,
    ...(reason ? { reason: reason.slice(0, 200) } : {}),
  });

  // Per-event guidance. Keep instructions terse -- the coordinator skill
  // covers the recovery ladder in detail; this nudge just tells it the
  // event happened and which direction to look.
  const guidance = eventType === "completed"
    ? `Task "${taskTitle}" completed. Read job_status, then either dispatch the next pending task with task_spawn_worker, or -- if the board is terminal AND the plan has nothing outstanding -- call run_complete.`
    : eventType === "failed"
    ? `Task "${taskTitle}" failed. Follow the recovery ladder: 1st attempt = retry as-is, 2nd = force decomposition, 3rd = operator_ask. Check recoveryAttempts in job_status before re-dispatching.`
    : `Task "${taskTitle}" was dropped (no longer needed). Check job_status to see what tasks remain and proceed normally.`;

  return `${TASK_EVENT_MARKER} ${payload}\n\n${guidance}`;
}

/**
 * Wake the coordinator immediately on a task lifecycle event. Fire-and-
 * forget: schedules via setImmediate so the calling tool can return its
 * own response without waiting for the nudge to land.
 *
 * `workerSessionKey` is optional. When provided, we mark auto-bump
 * pending on it synchronously so the worker's run-end announce flow
 * (which fires after the worker emits its final text) gets suppressed
 * by the same G1 patch that handles tools_load. Net effect: the
 * coordinator sees the task event once (this nudge), not twice (this
 * nudge + a later announce).
 */
export function wakeCoordinatorForTaskEvent(input: {
  jobId: string;
  taskId: string;
  taskTitle: string;
  eventType: TaskEventType;
  reason?: string;
  workerSessionKey?: string | null;
  sessionInputDeliver?: SessionInputDeliverFn;
  logger: TaggedLogger;
}): void {
  const {
    jobId,
    taskId,
    taskTitle,
    eventType,
    reason,
    workerSessionKey,
    sessionInputDeliver,
    logger,
  } = input;

  if (!sessionInputDeliver) {
    // Some tool-factory contexts (tests, edge boot phases) don't get the
    // subagent runtime. Falling back to the orchestrator's stale-active
    // path is acceptable -- worst case the wake takes ~2min instead of
    // ~5s. Log so the regression is visible if it starts happening in
    // prod.
    logger.warn(
      { evt: "coord-wake-session-input-missing", job: jobId, task: taskId },
      `coordinator-wake: session input unavailable for ${eventType} of task ${taskId}; falling back to orchestrator stale-active nudge`,
    );
    return;
  }

  // Synchronously mark auto-bump pending on the WORKER's session so the
  // run-end announce that will fire shortly (when the worker emits its
  // final text) gets suppressed. Must happen here, BEFORE setImmediate,
  // because the worker may emit its final response any moment.
  if (workerSessionKey) {
    markAutoBumpPending(workerSessionKey);
  }

  setImmediate(async () => {
    let coordinatorSessionKey: string | null = null;
    try {
      coordinatorSessionKey = await findCoordinatorSessionForTask(jobId, taskId, workerSessionKey);
    } catch (err) {
      logger.warn(
        { evt: "coord-wake-lookup-failed", job: jobId, task: taskId },
        `coordinator-wake: coordinator lookup failed for ${eventType} of task ${taskId}: ${(err as Error)?.message ?? err}`,
      );
      return;
    }
    if (!coordinatorSessionKey) {
      logger.info(
        { evt: "coord-wake-no-coordinator", job: jobId, task: taskId },
        `coordinator-wake: no coordinator session for run owning task ${taskId}; skipping ${eventType} nudge`,
      );
      return;
    }

    const message = buildEventMessage({ eventType, taskId, jobId, taskTitle, reason });
    const eventId = `task-event:${jobId}:${taskId}:${eventType}:${randomUUID()}`;
    const replyId = randomUUID();
    const sourceSessionKey = workerSessionKey || `agent:job:internal:${jobId}`;
    const originalReplyId = workerSessionKey
      ? getWorkerRunBySession(workerSessionKey)?.spawnIdempotencyKey
      : undefined;
    try {
      const receipt = await sessionInputDeliver({
        sessionKey: coordinatorSessionKey,
        idempotencyKey: eventId,
        input: {
          kind: "user",
          text: message,
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey,
            sourceTool: "task_event",
          },
          teamChat: {
            record: {
              threadId: `job:${jobId}:events`,
              replyId,
              ...(originalReplyId ? { replyTo: [originalReplyId] } : {}),
              fromAgentId: agentIdFromSessionKey(workerSessionKey, "job"),
              fromSessionKey: sourceSessionKey,
              toAgentId: agentIdFromSessionKey(coordinatorSessionKey, "coordinator"),
              toSessionKey: coordinatorSessionKey,
              deliveryMode: "wake",
              direction: "incoming",
              jobId,
              taskId,
            },
          },
        },
      });
      if (receipt.status === "dropped") {
        throw new Error("coordinator session input was dropped");
      }
      logger.info(
        { evt: "coord-wake-delivered", job: jobId, task: taskId, session: coordinatorSessionKey },
        `coordinator-wake: ${eventType} nudge delivered to ${coordinatorSessionKey} for task ${taskId}`,
      );
    } catch (err) {
      logger.warn(
        { evt: "coord-wake-deliver-failed", job: jobId, task: taskId, session: coordinatorSessionKey },
        `coordinator-wake: ${eventType} nudge deliver failed for task ${taskId}: ${(err as Error)?.message ?? err}`,
      );
    }
  });
}
