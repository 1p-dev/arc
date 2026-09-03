import { appendActivity, buildActivity } from "../../../jobs/store/activities.js";
import { recordTaskSession } from "../../../jobs/store/task-sessions.js";
import { listTasks, updateTaskFields } from "../../../jobs/store/tasks.js";
import { markWorkerLinked, workerCancellationRequested } from "../../../jobs/store/worker-ledger.js";
import { getTaggedLogger } from "../../../logging/tagged-log.js";
import { TaskLinkSessionInput } from "../registry/tool-schemas.js";

const log = getTaggedLogger("task-link");

export function createTaskLinkSessionTool(agentId?: string, ctxSessionKey?: string) {
  return {
    name: "task_link_session",
    label: "Link Session",
    description: "Link the current session to a task for live UI transcript.",
    parameters: TaskLinkSessionInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const {
        taskId,
        jobId,
        sessionKey: explicitKey,
      } = params as {
        taskId: string;
        jobId: string;
        sessionKey?: string;
      };

      const resolvedKey = explicitKey ?? ctxSessionKey;
      if (!resolvedKey) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "no_session",
                message: "No session key available. Provide one explicitly.",
              }),
            },
          ],
        };
      }

      const tasks = await listTasks(jobId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: "not_found", message: `Task ${taskId} not found.` }) },
          ],
        };
      }

      if (workerCancellationRequested(resolvedKey)) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "worker_cancelled",
                message: "This worker has a cancellation request recorded and must not link or continue task work.",
              }),
            },
          ],
        };
      }

      // Atomic single-row update -- only the sessionKey column changes. The old
      // `saveTasks(jobId, tasks)` rewrote the whole array, so two workers linking
      // within seconds (job 005b8509) could overwrite each other's claim with a
      // stale snapshot. This touches one row and cannot clobber siblings.
      await updateTaskFields(jobId, taskId, { sessionKey: resolvedKey });
      await appendActivity(
        jobId,
        buildActivity(
          jobId,
          taskId,
          "session_linked",
          agentId ?? "unknown",
          `Session linked: ${resolvedKey}`,
          resolvedKey,
        ),
      );
      recordTaskSession({ jobId, taskId, sessionKey: resolvedKey, role: "link" });
      markWorkerLinked({ jobId, taskId, workerSessionKey: resolvedKey, agentId });
      log.info(
        { evt: "task-session-linked", job: jobId, task: taskId, session: resolvedKey, caller: agentId ?? "unknown" },
        task.title,
      );

      return {
        content: [{ type: "text", text: JSON.stringify({ linked: true, taskId, sessionKey: resolvedKey }) }],
      };
    },
  };
}
