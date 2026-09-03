import { authoriseTaskMutation, refusedContent } from "../../../jobs/model/task-authorise.js";
import { appendActivity, buildActivity } from "../../../jobs/store/activities.js";
import { listTasks } from "../../../jobs/store/tasks.js";
import { touchWorkerSession, workerCancellationRequested } from "../../../jobs/store/worker-ledger.js";
import { getTaggedLogger } from "../../../logging/tagged-log.js";
import { TaskLogInput } from "../registry/tool-schemas.js";

const log = getTaggedLogger("task-log");

export function createTaskLogTool(agentId?: string, ctxSessionKey?: string) {
  return {
    name: "task_log",
    label: "Log Task Activity",
    description: "Add a log entry to a task's activity timeline.",
    parameters: TaskLogInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, jobId, message } = params as {
        taskId: string;
        jobId: string;
        message: string;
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
            tool: "task_log",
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
                message: "This worker has a cancellation request recorded and must not continue task work.",
              }),
            },
          ],
        };
      }

      touchWorkerSession(ctxSessionKey);
      const activity = buildActivity(jobId, taskId, "log", agentId ?? "unknown", message, ctxSessionKey);
      await appendActivity(jobId, activity);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ logged: true, taskId, activityId: activity.id }),
          },
        ],
      };
    },
  };
}
