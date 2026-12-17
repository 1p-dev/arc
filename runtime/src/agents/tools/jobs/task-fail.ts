import { randomUUID } from "crypto";
import { authoriseTaskMutation, refusedContent } from "../../../jobs/model/task-authorise.js";
import {
  type SessionInputDeliverFn,
  wakeCoordinatorForTaskEvent,
} from "../../../jobs/orchestrator/coordinator-wake.js";
import { postJobInboxEntrySafely } from "../../../jobs/orchestrator/job-inbox-entry.js";
import { readReleasedAttemptResult } from "../../../jobs/orchestrator/task-attempt-terminal.js";
import { appendActivity, buildActivity } from "../../../jobs/store/activities.js";
import { getJob, saveJob } from "../../../jobs/store/jobs.js";
import { listMessages, saveMessages } from "../../../jobs/store/mailbox.js";
import { recordTaskSession } from "../../../jobs/store/task-sessions.js";
import { listTasks, updateTaskFields } from "../../../jobs/store/tasks.js";
import { markWorkerTerminal, workerCancellationRequested } from "../../../jobs/store/worker-ledger.js";
import { getTaggedLogger } from "../../../logging/tagged-log.js";
import type { MailboxMessage } from "../../../orchestration/types.js";
import { clearWorkerInFlight } from "../../announce-suppression/worker-inflight.js";
import { TaskFailInput } from "../registry/tool-schemas.js";

const log = getTaggedLogger("task-fail");

/**
 * Marker a worker puts at the start of a task_fail reason when it is BUBBLING
 * an operator-only decision up to the coordinator (not reporting a real
 * failure). Workers are background processes -- they must not ask the operator
 * directly. They close with task_fail("OPERATOR INPUT NEEDED: <question>") so
 * the coordinator (which has all tools) can either resolve it or escalate to
 * the calling thread via job_request_input. When this marker is present we
 * SKIP the operator-failure alert: it isn't a failure to surface, it's a
 * question for the coordinator to handle. See job-worker / job-coordinator
 * skills + private-repo/1p/plans/coordinator-stability/.
 */
export const OPERATOR_INPUT_BUBBLE_MARKER = "OPERATOR INPUT NEEDED";

export function createTaskFailTool(
  agentId?: string,
  ctxSessionKey?: string,
  sessionInputDeliver?: SessionInputDeliverFn,
) {
  return {
    name: "task_fail",
    label: "Fail Task",
    description: "Mark a task as failed with a reason.",
    parameters: TaskFailInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, jobId, reason } = params as {
        taskId: string;
        jobId: string;
        reason: string;
      };

      const tasks = await listTasks(jobId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: "not_found", message: `Task ${taskId} not found.` }) },
          ],
        };
      }

      const auth = await authoriseTaskMutation(task, ctxSessionKey);
      if (!auth.ok) {
        log.warn(
          {
            evt: "task-mutation-refused",
            tool: "task_fail",
            job: jobId,
            task: taskId,
            session: ctxSessionKey,
            run: auth.run?.id,
          },
          auth.reason ?? "cross-lane mutation",
        );
        return refusedContent(auth);
      }

      // An operator stop already wrote this attempt's terminal result. The
      // stopped turn can survive the exec SIGTERM by seconds and report after
      // it (0.3.206 probe, finding 4: the board went from "Worker stopped by
      // the operator." to a SIGTERM abort, reading as a worker fault for an
      // ending nobody's code caused). The release stands, and no second
      // coordinator notice is sent, because this returns before the wake.
      const releasedResult = readReleasedAttemptResult(task);
      if (releasedResult) {
        log.warn(
          { evt: "task-fail-after-operator-stop", job: jobId, task: taskId, session: ctxSessionKey },
          "late task_fail after an operator stop; the released result stands",
        );
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "operator_stop",
                message:
                  `This task was released when the operator stopped its worker, and that result stands: "${releasedResult}" ` +
                  "Your run was ended by that stop, so this report is about the stop and not about the work. " +
                  "Do not report it again and do not treat it as a failure to recover from; the operator picks the work up when they choose.",
                result: releasedResult,
              }),
            },
          ],
        };
      }

      if (workerCancellationRequested(ctxSessionKey)) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "worker_cancelled",
                message: "This worker has a cancellation request recorded; late task_fail ignored.",
              }),
            },
          ],
        };
      }

      task.status = "failed";
      task.completedAt = new Date().toISOString();
      task.result = reason;
      // Atomic single-row update (in-memory copy mutated for the response body).
      await updateTaskFields(jobId, taskId, { status: "failed", completedAt: task.completedAt, result: reason });
      const reporter = agentId ?? task.assignedTo ?? "unknown";
      await appendActivity(
        jobId,
        buildActivity(jobId, taskId, "failed", reporter, reason.slice(0, 120), ctxSessionKey),
      );
      recordTaskSession({
        jobId,
        taskId,
        sessionKey: ctxSessionKey,
        role: "fail",
        agentId: reporter,
        message: reason.slice(0, 200),
      });
      markWorkerTerminal({ workerSessionKey: ctxSessionKey, status: "failed", error: reason.slice(0, 500) });
      // Worker is done (failed) -- stop suppressing its coordinator's run-end announce.
      clearWorkerInFlight(ctxSessionKey);
      log.warn(
        { evt: "task-failed", job: jobId, task: taskId, session: ctxSessionKey, reporter, title: task.title },
        reason.slice(0, 200),
      );

      // Wake the coordinator immediately. task_fail typically needs a
      // faster reaction than task_complete -- the recovery ladder (retry
      // / decompose / escalate) has to fire before the orchestrator's
      // 2-minute stale-active fallback. Suppresses the worker's later
      // run-end announce so the coordinator sees the failure once.
      wakeCoordinatorForTaskEvent({
        jobId,
        taskId,
        taskTitle: task.title,
        eventType: "failed",
        reason,
        workerSessionKey: ctxSessionKey,
        sessionInputDeliver,
        logger: log,
      });

      // Worker bubbling an operator-only decision up to the coordinator: not a
      // real failure to alert on. Skip the operator mailbox alert -- the
      // coordinator reads the reason (delivered via the [[oc:task-event]]
      // wake) and either resolves it or escalates cleanly with
      // job_request_input.
      const isOperatorInputBubble = reason.trim().toUpperCase().startsWith(OPERATOR_INPUT_BUBBLE_MARKER);

      const job = await getJob(jobId);
      if (job && !isOperatorInputBubble) {
        job.updatedAt = new Date().toISOString();
        await saveJob(job);
        const messages = await listMessages(jobId);
        const msg: MailboxMessage = {
          id: randomUUID(),
          jobId,
          taskId,
          fromAgentId: reporter,
          toAgentId: "operator",
          inputNeeded: true,
          alertKind: "task_failure",
          subject: `Task failed: ${task.title}`,
          body: [`Task "${task.title}" (${taskId}) failed.`, `Run: ${task.runId}`, `Reason: ${reason}`].join("\n\n"),
          sentAt: new Date().toISOString(),
          readBy: [],
        };
        messages.push(msg);
        await saveMessages(jobId, messages);
        // The inbox gets it too, one entry per task however often it fails.
        await postJobInboxEntrySafely({
          jobId,
          taskId,
          ...(task.runId ? { runId: task.runId } : {}),
          title: `Task failed: ${task.title}`,
          context: `Task "${task.title}" in job "${job.title}" failed.\n\nReason: ${reason.slice(0, 500)}`,
          kind: "inform",
          urgency: "low",
        });
      }

      return {
        content: [{ type: "text", text: JSON.stringify(task, null, 2) }],
      };
    },
  };
}
