import { randomUUID } from "crypto";
import { describeFlowdownCorrectionMove } from "../../../flowdown/builds/correction-move.js";
import { reactivateJobIfNeeded } from "../../../jobs/model/reactivate.js";
import { appendActivity, buildActivity } from "../../../jobs/store/activities.js";
import { getJob, saveJob } from "../../../jobs/store/jobs.js";
import { listMessages, saveMessages } from "../../../jobs/store/mailbox.js";
import { recordTaskSession } from "../../../jobs/store/task-sessions.js";
import { listTasks, updateTaskFields } from "../../../jobs/store/tasks.js";
import { getTaggedLogger } from "../../../logging/tagged-log.js";
import type { MailboxMessage } from "../../../orchestration/types.js";
import { TaskRetryInput } from "../registry/tool-schemas.js";

const log = getTaggedLogger("task-retry");

export function createTaskRetryTool(agentId?: string, ctxSessionKey?: string) {
  return {
    name: "task_retry",
    label: "Retry Task",
    description: "Reset a failed task to pending and escalate to the coordinator.",
    parameters: TaskRetryInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, jobId, reason } = params as {
        taskId: string;
        jobId: string;
        reason?: string;
      };

      const tasks = await listTasks(jobId);
      const task = tasks.find((candidate) => candidate.id === taskId);
      if (!task) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: "not_found", message: `Task ${taskId} not found.` }) },
          ],
        };
      }

      if (task.status === "done" || task.status === "cancelled") {
        // #613: true, and the third of three refusals that pointed at each
        // other when an accepted Flowdown build turned out to be wrong. The
        // reserved compile task is `done` precisely because the build was
        // accepted, so the retry that looks like the way back is the one move
        // that can never work. Name the door that does.
        const correction = describeFlowdownCorrectionMove(await getJob(jobId)) ?? "";
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "invalid_status",
                message: `Cannot retry a ${task.status} task.${correction}`,
              }),
            },
          ],
        };
      }

      const failureResult = task.result;
      const previousAssignee = task.assignedTo;

      const hadApprovedPlan = task.plan && task.planApprovedBy;
      task.status = hadApprovedPlan ? "approved" : "pending";
      task.assignedTo = undefined;
      task.claimedAt = undefined;
      task.completedAt = undefined;
      task.sessionKey = undefined;
      task.result = undefined;

      await updateTaskFields(jobId, taskId, {
        status: task.status,
        assignedTo: undefined,
        claimedAt: undefined,
        completedAt: undefined,
        sessionKey: undefined,
        result: undefined,
      });
      await appendActivity(
        jobId,
        buildActivity(
          jobId,
          taskId,
          "escalated",
          agentId ?? "operator",
          reason ?? "Task escalated for re-evaluation",
          ctxSessionKey,
        ),
      );
      recordTaskSession({
        jobId,
        taskId,
        sessionKey: ctxSessionKey,
        role: "retry",
        agentId: agentId ?? "operator",
        message: reason,
      });
      log.info(
        {
          evt: "task-retried",
          job: jobId,
          task: taskId,
          session: ctxSessionKey,
          caller: agentId ?? "operator",
          title: task.title,
        },
        reason ?? "task escalated",
      );

      const job = await getJob(jobId);
      if (job) {
        const now = new Date().toISOString();
        if (job.status === "active") {
          job.updatedAt = now;
          await saveJob(job);
        } else {
          await reactivateJobIfNeeded(job, now);
        }
        const msg: MailboxMessage = {
          id: randomUUID(),
          jobId,
          taskId,
          fromAgentId: agentId ?? "operator",
          toAgentId: job.team.coordinator.agentId,
          subject: `Escalated: ${task.title}`,
          body: [
            `Task "${task.title}" (${taskId}) has been escalated for re-evaluation.`,
            reason ? `Reason: ${reason}` : "",
            failureResult ? `Previous result: ${failureResult}` : "",
            previousAssignee ? `Previously assigned to: ${previousAssignee}` : "",
            `The task is now ${task.status} and ready to be re-assigned.`,
          ]
            .filter(Boolean)
            .join("\n\n"),
          sentAt: new Date().toISOString(),
          readBy: [],
        };

        const messages = await listMessages(jobId);
        messages.push(msg);
        await saveMessages(jobId, messages);
      }

      return {
        content: [{ type: "text", text: JSON.stringify({ retried: true, taskId, newStatus: task.status }) }],
      };
    },
  };
}
