import { randomUUID } from "crypto";
import { planLifecycleRejection } from "../../../jobs/model/plan-routing.js";
import { appendActivity, buildActivity } from "../../../jobs/store/activities.js";
import { getJob } from "../../../jobs/store/jobs.js";
import { listMessages, saveMessages } from "../../../jobs/store/mailbox.js";
import { listTasks, updateTaskFields } from "../../../jobs/store/tasks.js";
import type { MailboxMessage } from "../../../orchestration/types.js";
import { TaskRejectPlanInput } from "../registry/tool-schemas.js";

export function createTaskRejectPlanTool(agentId?: string) {
  return {
    name: "task_reject_plan",
    label: "Reject Plan",
    description: "Reject a submitted plan. The task returns to pending so the agent can revise and resubmit.",
    parameters: TaskRejectPlanInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, jobId, reason } = params as {
        taskId: string;
        jobId: string;
        reason: string;
      };

      const job = await getJob(jobId);
      if (!job) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Job ${jobId} not found.` }) }],
        };
      }

      const tasks = await listTasks(jobId);
      const task = tasks.find((candidate) => candidate.id === taskId);
      if (!task) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: "not_found", message: `Task ${taskId} not found.` }) },
          ],
        };
      }

      if (task.status !== "planning") {
        return {
          content: [{ type: "text", text: JSON.stringify(planLifecycleRejection("reject", task.status)) }],
        };
      }

      const submitter = task.assignedTo;
      task.status = "pending";
      task.plan = undefined;
      task.assignedTo = undefined;
      await updateTaskFields(jobId, taskId, { status: "pending", plan: undefined, assignedTo: undefined });
      await appendActivity(
        jobId,
        buildActivity(jobId, taskId, "plan_rejected", agentId ?? "operator", reason.slice(0, 120)),
      );

      if (submitter) {
        const msg: MailboxMessage = {
          id: randomUUID(),
          jobId,
          taskId,
          fromAgentId: agentId ?? "operator",
          toAgentId: submitter,
          subject: `Plan rejected: ${task.title}`,
          body: `Your plan for "${task.title}" was rejected.\n\nReason: ${reason}\n\nPlease revise and resubmit via task_submit_plan.`,
          sentAt: new Date().toISOString(),
          readBy: [],
        };

        const messages = await listMessages(jobId);
        messages.push(msg);
        await saveMessages(jobId, messages);
      }

      return {
        content: [{ type: "text", text: JSON.stringify({ rejected: true, taskId }) }],
      };
    },
  };
}
