import { randomUUID } from "crypto";
import { TaskFailInput } from "../tool-schemas.js";
import { appendActivity, buildActivity, getJob, listMessages, listTasks, recordTaskSession, saveJob, saveMessages, saveTasks } from "../registry.js";
import type { MailboxMessage } from "../types.js";
import { getTaggedLogger } from "../log.js";
import { type SubagentRunFn, wakeCoordinatorForTaskEvent } from "../coordinator-wake.js";

const log = getTaggedLogger("task-fail");

export function createTaskFailTool(agentId?: string, ctxSessionKey?: string, subagentRun?: SubagentRunFn) {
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
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Task ${taskId} not found.` }) }],
        };
      }

      task.status = "failed";
      task.completedAt = new Date().toISOString();
      task.result = reason;
      await saveTasks(jobId, tasks);
      const reporter = agentId ?? task.assignedTo ?? "unknown";
      await appendActivity(jobId, buildActivity(jobId, taskId, "failed", reporter, reason.slice(0, 120), ctxSessionKey));
      recordTaskSession({ jobId, taskId, sessionKey: ctxSessionKey, role: "fail", agentId: reporter, message: reason.slice(0, 200) });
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
        subagentRun,
        logger: log,
      });

      const job = await getJob(jobId);
      if (job) {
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
          body: [
            `Task "${task.title}" (${taskId}) failed.`,
            `Run: ${task.runId}`,
            `Reason: ${reason}`,
          ].join("\n\n"),
          sentAt: new Date().toISOString(),
          readBy: [],
        };
        messages.push(msg);
        await saveMessages(jobId, messages);
      }

      return {
        content: [{ type: "text", text: JSON.stringify(task, null, 2) }],
      };
    },
  };
}

