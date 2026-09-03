import { authoriseTaskMutation, refusedContent } from "../../../jobs/model/task-authorise.js";
import {
  type SessionInputDeliverFn,
  wakeCoordinatorForTaskEvent,
} from "../../../jobs/orchestrator/coordinator-wake.js";
import { appendActivity, buildActivity } from "../../../jobs/store/activities.js";
import { getJob, saveJob } from "../../../jobs/store/jobs.js";
import { recordTaskSession } from "../../../jobs/store/task-sessions.js";
import { listTasks, updateTaskFields } from "../../../jobs/store/tasks.js";
import { markWorkerTerminal, workerCancellationRequested } from "../../../jobs/store/worker-ledger.js";
import { getTaggedLogger } from "../../../logging/tagged-log.js";
import { clearWorkerInFlight } from "../../announce-suppression/worker-inflight.js";
import { TaskDropInput } from "../registry/tool-schemas.js";

const log = getTaggedLogger("task-drop");

/**
 * Drop a task that is no longer needed. Distinct from `task_fail` because:
 *
 *   - `task_fail` means "the worker attempted this and could not complete
 *     it" -- the orchestrator's unhandled-failure detector surfaces these
 *     to the operator as something that needs attention.
 *   - `task_drop` means "this task no longer needs doing" -- the plan
 *     changed, another task supersedes it, the triviality gate fired and
 *     the pre-created Setup & Plan isn't needed. NOT a failure; the
 *     orchestrator's unhandled-failure detector ignores `dropped` status.
 *
 * Status flow: pending|approved|claimed|planning -> dropped (terminal).
 * Already-terminal tasks (done/failed/dropped) cannot be dropped again.
 *
 * Unlike task_fail, this does NOT send an operator alert -- a dropped
 * task is an intentional orchestration decision, not an error condition.
 */
export function createTaskDropTool(
  agentId?: string,
  ctxSessionKey?: string,
  sessionInputDeliver?: SessionInputDeliverFn,
) {
  return {
    name: "task_drop",
    label: "Drop Task",
    description:
      "Mark a task as no longer needed. Use this -- NOT task_fail -- when the plan changed, " +
      "another task supersedes this one, the triviality gate decided no planning is needed, " +
      "or the operator redirected work elsewhere. `task_fail` is reserved for actual failures " +
      "(the worker tried and could not finish). Dropping a task is a clean orchestration " +
      "action and does NOT surface as an error to the operator.",
    parameters: TaskDropInput,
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
            tool: "task_drop",
            job: jobId,
            task: taskId,
            session: ctxSessionKey,
            run: auth.run?.id,
          },
          auth.reason ?? "cross-lane mutation",
        );
        return refusedContent(auth);
      }

      if (workerCancellationRequested(ctxSessionKey)) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "worker_cancelled",
                message: "This worker has a cancellation request recorded; late task_drop ignored.",
              }),
            },
          ],
        };
      }

      if (
        task.status === "done" ||
        task.status === "failed" ||
        task.status === "dropped" ||
        task.status === "cancelled"
      ) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "invalid_status",
                message: `Task is already terminal ("${task.status}"); cannot drop.`,
              }),
            },
          ],
        };
      }

      task.status = "dropped";
      task.completedAt = new Date().toISOString();
      task.result = reason;
      await updateTaskFields(jobId, taskId, { status: "dropped", completedAt: task.completedAt, result: reason });
      const reporter = agentId ?? task.assignedTo ?? "unknown";
      await appendActivity(
        jobId,
        buildActivity(jobId, taskId, "dropped", reporter, reason.slice(0, 120), ctxSessionKey),
      );
      recordTaskSession({
        jobId,
        taskId,
        sessionKey: ctxSessionKey,
        role: "drop",
        agentId: reporter,
        message: reason.slice(0, 200),
      });
      markWorkerTerminal({ workerSessionKey: ctxSessionKey, status: "cancelled", error: reason.slice(0, 500) });
      // Worker is done (dropped) -- stop suppressing its coordinator's run-end announce.
      clearWorkerInFlight(ctxSessionKey);
      log.info(
        { evt: "task-dropped", job: jobId, task: taskId, session: ctxSessionKey, reporter, title: task.title },
        reason.slice(0, 200),
      );

      // Wake the coordinator if a worker session called task_drop
      // (rare -- task_drop is mostly a coordinator-side decision). When
      // the COORDINATOR itself drops a task it's already aware; the
      // wake call's subsequent job_status read still works, just no
      // new information surfaces. Keeping the call unconditional
      // matches task_complete / task_fail and keeps the surface uniform.
      wakeCoordinatorForTaskEvent({
        jobId,
        taskId,
        taskTitle: task.title,
        eventType: "dropped",
        reason,
        workerSessionKey: ctxSessionKey,
        sessionInputDeliver,
        logger: log,
      });

      const job = await getJob(jobId);
      if (job) {
        job.updatedAt = new Date().toISOString();
        await saveJob(job);
      }

      return {
        content: [{ type: "text", text: JSON.stringify(task, null, 2) }],
      };
    },
  };
}
