// The restart nudge: after a gateway restart, a worker that still holds a
// claimed task is told, in its own session, to carry on. `startupRecovery`
// (service.ts) queues one per task on the job's orchestrator state, and
// `job.healthCheck` drains them through here.
//
// The runtime sends it, and says it is the runtime's. The browser used to: it
// read the queued nudges off `job.healthCheck` and sent each through the
// `agent` method with nothing declared, which that method takes for a person
// writing. Every worker holding a task across a restart, with a tab open, was
// then a chat a person had written in: the web chat for good, and
// operator-engaged for ten minutes.

import { randomUUID } from "node:crypto";
import type { TaggedLogger } from "../../logging/tagged-log.js";
import type { Job, TaskResumeNudge } from "../../orchestration/types.js";
import { runtimeNoticeInputProvenance } from "../../sessions/input-provenance.js";
import { noticeOriginForSession } from "../../sessions/session-origin.js";
import { type StandingWorkerStop, standingWorkerStop } from "../lifecycle/worker-stop-state.js";
import type { SubagentRun } from "./timings.js";

/** The marker the web chat draws as its restart card (`ui/src/components/chat/GatewayRestartCard.tsx`). */
const TASK_RESUME_NUDGE_MARKER = "[[oc:gateway-restart]]";

/**
 * The nudge's text: the marker and the ids the card reads on the first line,
 * then the instruction, which is what the model acts on and what any surface
 * without the card shows.
 */
export function taskResumeNudgeMessage(
  job: Pick<Job, "id" | "title">,
  nudge: Pick<TaskResumeNudge, "taskId" | "taskTitle">,
): string {
  const payload = JSON.stringify({
    taskId: nudge.taskId,
    jobId: job.id,
    taskTitle: nudge.taskTitle,
    jobTitle: job.title,
  });
  return (
    `${TASK_RESUME_NUDGE_MARKER} ${payload}\n\n` +
    `[Runtime restart] The runtime restarted while you were working on ` +
    `task "${nudge.taskTitle}" (${nudge.taskId}) in job "${job.title}". ` +
    `Your prior context is still in this session -- pick up where you left off. ` +
    `If you had already completed the work, call task_complete now; otherwise resume.`
  );
}

/**
 * Send each nudge to its worker's session. The caller has already taken them
 * off the job, so a nudge is sent at most once: one that cannot be sent is
 * logged and left to the job's ordinary recovery.
 */
export async function sendTaskResumeNudges(
  job: Pick<Job, "id" | "title">,
  nudges: readonly TaskResumeNudge[],
  subagentRun: SubagentRun,
  log: TaggedLogger,
): Promise<void> {
  for (const nudge of nudges) {
    // Read when it is sent, not when it was queued: a worker cancelled before
    // the restart, or since, is not told to carry on (its task tools refuse
    // it), and neither is one a manager halted, whose notice says to do
    // nothing more until that manager resumes it. The claim stays for its
    // coordinator to reassign.
    let stop: StandingWorkerStop | undefined;
    try {
      stop = standingWorkerStop(nudge.sessionKey);
    } catch (err) {
      // Unread, it may be standing: this worker is not told to carry on, and the rest still are.
      log.warn(
        { evt: "task-resume-nudge-failed", job: job.id, task: nudge.taskId, session: nudge.sessionKey },
        `the worker's stop state could not be read: ${(err as Error)?.message ?? String(err)}`,
      );
      continue;
    }
    if (stop) {
      log.info(
        { evt: "task-resume-nudge-skipped", job: job.id, task: nudge.taskId, session: nudge.sessionKey, stop },
        `the worker is ${stop}; no restart nudge`,
      );
      continue;
    }
    try {
      await subagentRun({
        sessionKey: nudge.sessionKey,
        message: taskResumeNudgeMessage(job, nudge),
        deliver: false,
        idempotencyKey: randomUUID(),
        // No sender session: a manager's message would lift the worker's halt.
        inputProvenance: runtimeNoticeInputProvenance(
          "gateway_restart",
          undefined,
          noticeOriginForSession(nudge.sessionKey),
        ),
      });
      log.info(
        { evt: "task-resume-nudge-sent", job: job.id, task: nudge.taskId, session: nudge.sessionKey },
        "told the worker to carry on with its claimed task after the restart",
      );
    } catch (err) {
      log.warn(
        { evt: "task-resume-nudge-failed", job: job.id, task: nudge.taskId, session: nudge.sessionKey },
        `the restart nudge could not be sent: ${(err as Error)?.message ?? String(err)}`,
      );
    }
  }
}
