import { TaskCompleteInput } from "../tool-schemas.js";
import { getJob, listRuns, listTasks, recordTaskSession, saveJob, saveTasks, appendActivity, buildActivity } from "../registry.js";
import { getTaggedLogger } from "../log.js";
import { type SubagentRunFn, wakeCoordinatorForTaskEvent } from "../coordinator-wake.js";
import { classifyTerminal } from "../job-safety.js";
import { authoriseTaskMutation, refusedContent } from "./task-authorise.js";
import { clearWorkerInFlight } from "./worker-inflight-tracker.js";
import { markWorkerTerminal, workerCancellationRequested } from "../worker-ledger.js";

const log = getTaggedLogger("task-complete");

export function createTaskCompleteTool(ctxSessionKey?: string, subagentRun?: SubagentRunFn) {
  return {
    name: "task_complete",
    label: "Complete Task",
    description:
      "Mark a claimed task as done. Returns the updated task and a list of tasks that are now unblocked.",
    parameters: TaskCompleteInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, jobId, result } = params as {
        taskId: string;
        jobId: string;
        result: string;
      };

      const tasks = await listTasks(jobId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Task ${taskId} not found.` }) }],
        };
      }

      const auth = await authoriseTaskMutation(task, ctxSessionKey);
      if (!auth.ok) {
        log.warn(
          { evt: "task-mutation-refused", tool: "task_complete", job: jobId, task: taskId, session: ctxSessionKey, run: auth.run?.id },
          auth.reason ?? "cross-lane mutation",
        );
        return refusedContent(auth);
      }

      if (task.status !== "claimed") {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "invalid_status", message: `Task is "${task.status}"; only claimed tasks can be completed.` }) }],
        };
      }

      if (workerCancellationRequested(ctxSessionKey)) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "worker_cancelled",
              message: "This worker has a cancellation request recorded; late task_complete ignored.",
            }),
          }],
        };
      }

      task.status = "done";
      task.completedAt = new Date().toISOString();
      task.result = result;
      await saveTasks(jobId, tasks);
      await appendActivity(jobId, buildActivity(jobId, taskId, "completed", task.assignedTo ?? "unknown", result.slice(0, 120), ctxSessionKey));
      recordTaskSession({ jobId, taskId, sessionKey: ctxSessionKey, role: "complete", agentId: task.assignedTo });
      markWorkerTerminal({ workerSessionKey: ctxSessionKey, status: "done" });
      // Worker is done -- stop suppressing its coordinator's run-end announce.
      clearWorkerInFlight(ctxSessionKey);
      log.info(
        { evt: "task-completed", job: jobId, task: taskId, session: ctxSessionKey, agent: task.assignedTo ?? "unknown" },
        task.title,
      );

      // Wake the coordinator immediately rather than waiting for the
      // worker's run-end announce (~tens of seconds to minutes from
      // here, depending on how much narration the worker emits after
      // task_complete). Marks auto-bump pending on the worker session
      // so the subsequent run-end announce gets suppressed -- the
      // coordinator should see ONE notification, not two.
      wakeCoordinatorForTaskEvent({
        jobId,
        taskId,
        taskTitle: task.title,
        eventType: "completed",
        workerSessionKey: ctxSessionKey,
        subagentRun,
        logger: log,
      });

      // Find newly unblocked tasks
      const unblocked = tasks.filter(
        (t) =>
          t.status === "pending" &&
          t.dependsOn.length > 0 &&
          t.dependsOn.every((depId) => {
            const dep = tasks.find((d) => d.id === depId);
            return dep?.status === "done";
          })
      );

      // Auto-complete only when every task AND run is terminal AND clean (#29).
      // "dropped" is an acceptable clean outcome (coordinator-superseded), but a
      // FAILED task/run means the job didn't finish cleanly -- park it for the
      // operator instead of flipping to `completed`.
      {
        const runs = await listRuns(jobId);
        const term = classifyTerminal(runs, tasks);
        if (term.allTerminal) {
          const job = await getJob(jobId);
          if (job && job.status === "active") {
            if (term.allClean) {
              job.status = "completed";
              job.updatedAt = new Date().toISOString();
              await saveJob(job);
            } else if (term.hasFailures) {
              job.orchestrator = {
                ...job.orchestrator,
                needsOperatorAt: new Date().toISOString(),
                needsOperatorReason: "Job finished with failed tasks/runs; awaiting operator review.",
              };
              job.updatedAt = new Date().toISOString();
              await saveJob(job);
            }
          }
        }
      }

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            completed: task,
            unblocked: unblocked.map((t) => ({ id: t.id, title: t.title })),
          }, null, 2),
        }],
      };
    },
  };
}

