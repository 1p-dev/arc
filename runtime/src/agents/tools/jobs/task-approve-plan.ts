import { randomUUID } from "crypto";
import { planLifecycleRejection } from "../../../jobs/model/plan-routing.js";
import { appendActivity, buildActivity } from "../../../jobs/store/activities.js";
import { getJob } from "../../../jobs/store/jobs.js";
import { listMessages, saveMessages } from "../../../jobs/store/mailbox.js";
import { listTasks, updateTaskFields } from "../../../jobs/store/tasks.js";
import type { MailboxMessage } from "../../../orchestration/types.js";
import { TaskApprovePlanInput } from "../registry/tool-schemas.js";

export function createTaskApprovePlanTool(agentId?: string) {
  return {
    name: "task_approve_plan",
    label: "Approve Plan",
    description: "Approve a submitted plan so the agent can claim and execute the task. Coordinator only.",
    parameters: TaskApprovePlanInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, jobId, notes } = params as {
        taskId: string;
        jobId: string;
        notes?: string;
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
          content: [{ type: "text", text: JSON.stringify(planLifecycleRejection("approve", task.status)) }],
        };
      }

      task.status = "approved";
      task.planApprovedBy = agentId ?? "operator";
      await updateTaskFields(jobId, taskId, { status: "approved", planApprovedBy: task.planApprovedBy });
      await appendActivity(jobId, buildActivity(jobId, taskId, "plan_approved", agentId ?? "operator", task.title));

      if (notes && task.assignedTo) {
        const msg: MailboxMessage = {
          id: randomUUID(),
          jobId,
          taskId,
          fromAgentId: agentId ?? "operator",
          toAgentId: task.assignedTo,
          subject: `Plan approved: ${task.title}`,
          body: `Your plan for "${task.title}" has been approved.\n\nNotes: ${notes}\n\nYou may now call task_claim to proceed.`,
          sentAt: new Date().toISOString(),
          readBy: [],
        };

        const messages = await listMessages(jobId);
        messages.push(msg);
        await saveMessages(jobId, messages);
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ approved: true, taskId, assignedTo: task.assignedTo }),
          },
        ],
      };
    },
  };
}
