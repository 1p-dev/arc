import { randomUUID } from "crypto";
import { TaskRejectPlanInput } from "../tool-schemas.js";
import { getTeam, listTasks, saveTasks, listMessages, saveMessages, appendActivity, buildActivity } from "../registry.js";
import type { MailboxMessage } from "../types.js";

export function createTaskRejectPlanTool(agentId?: string) {
  return {
    name: "task_reject_plan",
    label: "Reject Plan",
    description:
      "Reject a submitted plan. The task returns to pending so the agent can revise and resubmit.",
    parameters: TaskRejectPlanInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, teamId, reason } = params as {
        taskId: string;
        teamId: string;
        reason: string;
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

      if (task.status !== "planning") {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "invalid_status", message: `Task is "${task.status}"; only tasks in "planning" status can be rejected.` }) }],
        };
      }

      const submitter = task.assignedTo;
      task.status = "pending";
      task.plan = undefined;
      task.assignedTo = undefined;
      await saveTasks(teamId, tasks);
      await appendActivity(teamId, buildActivity(teamId, taskId, "plan_rejected", agentId ?? "operator", reason.slice(0, 120)));

      // Notify the submitter
      if (submitter) {
        const msg: MailboxMessage = {
          id: randomUUID(),
          teamId,
          fromAgentId: agentId ?? "operator",
          toAgentId: submitter,
          subject: `Plan rejected: ${task.title}`,
          body: `Your plan for "${task.title}" was rejected.\n\nReason: ${reason}\n\nPlease revise and resubmit via task_submit_plan.`,
          sentAt: new Date().toISOString(),
          readBy: [],
        };

        const messages = await listMessages(teamId);
        messages.push(msg);
        await saveMessages(teamId, messages);
      }

      return {
        content: [{ type: "text", text: JSON.stringify({ rejected: true, taskId }) }],
      };
    },
  };
}
