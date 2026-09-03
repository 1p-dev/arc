import { randomUUID } from "crypto";
import { planLifecycleRejection } from "../../../jobs/model/plan-routing.js";
import { appendActivity, buildActivity } from "../../../jobs/store/activities.js";
import { getJob } from "../../../jobs/store/jobs.js";
import { listMessages, saveMessages } from "../../../jobs/store/mailbox.js";
import { listTasks, updateTaskFields } from "../../../jobs/store/tasks.js";
import type { MailboxMessage } from "../../../orchestration/types.js";
import { TaskSubmitPlanInput } from "../registry/tool-schemas.js";

export function createTaskSubmitPlanTool(agentId?: string) {
  return {
    name: "task_submit_plan",
    label: "Submit Plan",
    description:
      "Submit a plan for review before claiming a task. Required when the job has planApproval enabled. " +
      "Only a `pending` task can have a plan submitted: an `approved` task has already cleared review and must be " +
      "dispatched with task_spawn_worker instead -- re-submitting would discard the approval on record.",
    parameters: TaskSubmitPlanInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, jobId, plan } = params as {
        taskId: string;
        jobId: string;
        plan: string;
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

      if (task.status !== "pending") {
        return {
          content: [{ type: "text", text: JSON.stringify(planLifecycleRejection("submit", task.status)) }],
        };
      }

      task.status = "planning";
      task.plan = plan;
      task.assignedTo = agentId ?? "unknown";
      await updateTaskFields(jobId, taskId, { status: "planning", plan, assignedTo: task.assignedTo });
      await appendActivity(jobId, buildActivity(jobId, taskId, "plan_submitted", agentId ?? "unknown", task.title));

      const msg: MailboxMessage = {
        id: randomUUID(),
        jobId,
        taskId,
        fromAgentId: agentId ?? "unknown",
        toAgentId: job.team.coordinator.agentId,
        subject: `Plan ready for review: ${task.title}`,
        body: `${agentId ?? "An agent"} has submitted a plan for task "${task.title}" (${taskId}).\n\nCall task_approve_plan or task_reject_plan to proceed.\n\nPlan:\n${plan}`,
        sentAt: new Date().toISOString(),
        readBy: [],
      };

      const messages = await listMessages(jobId);
      messages.push(msg);
      await saveMessages(jobId, messages);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: "submitted",
              taskId,
              notifiedCoordinator: job.team.coordinator.agentId,
            }),
          },
        ],
      };
    },
  };
}
