import { randomUUID } from "crypto";
import { TaskSubmitPlanInput } from "../tool-schemas.js";
import { getTeam, listTasks, saveTasks, listMessages, saveMessages, appendActivity, buildActivity } from "../registry.js";
import type { MailboxMessage } from "../types.js";

export function createTaskSubmitPlanTool(agentId?: string) {
  return {
    name: "task_submit_plan",
    label: "Submit Plan",
    description:
      "Submit a plan for review before claiming a task. Required when the team has planApproval enabled.",
    parameters: TaskSubmitPlanInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, teamId, plan } = params as {
        taskId: string;
        teamId: string;
        plan: string;
      };

      const team = await getTeam(teamId);
      if (!team) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Team ${teamId} not found.` }) }],
        };
      }

      const tasks = await listTasks(teamId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Task ${taskId} not found.` }) }],
        };
      }

      if (task.status !== "pending") {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "invalid_status", message: `Task is "${task.status}"; only pending tasks can have plans submitted.` }) }],
        };
      }

      task.status = "planning";
      task.plan = plan;
      task.assignedTo = agentId ?? "unknown";
      await saveTasks(teamId, tasks);
      await appendActivity(teamId, buildActivity(teamId, taskId, "plan_submitted", agentId ?? "unknown", task.title));

      // Notify the coordinator via mailbox
      const msg: MailboxMessage = {
        id: randomUUID(),
        teamId,
        fromAgentId: agentId ?? "unknown",
        toAgentId: team.coordinator.agentId,
        subject: `Plan ready for review: ${task.title}`,
        body: `${agentId ?? "An agent"} has submitted a plan for task "${task.title}" (${taskId}).\n\nCall task_approve_plan or task_reject_plan to proceed.\n\nPlan:\n${plan}`,
        sentAt: new Date().toISOString(),
        readBy: [],
      };

      const messages = await listMessages(teamId);
      messages.push(msg);
      await saveMessages(teamId, messages);

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            status: "submitted",
            taskId,
            notifiedCoordinator: team.coordinator.agentId,
          }),
        }],
      };
    },
  };
}
