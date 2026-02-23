import { randomUUID } from "crypto";
import { TaskApprovePlanInput } from "../tool-schemas.js";
import { getTeam, listTasks, saveTasks, listMessages, saveMessages, appendActivity, buildActivity } from "../registry.js";
import type { MailboxMessage } from "../types.js";

export function createTaskApprovePlanTool(agentId?: string) {
  return {
    name: "task_approve_plan",
    label: "Approve Plan",
    description:
      "Approve a submitted plan so the agent can claim and execute the task. Coordinator only.",
    parameters: TaskApprovePlanInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, teamId, notes } = params as {
        taskId: string;
        teamId: string;
        notes?: string;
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
          content: [{ type: "text", text: JSON.stringify({ error: "invalid_status", message: `Task is "${task.status}"; only tasks in "planning" status can be approved.` }) }],
        };
      }

      task.status = "approved";
      task.planApprovedBy = agentId ?? "operator";
      await saveTasks(teamId, tasks);
      await appendActivity(teamId, buildActivity(teamId, taskId, "plan_approved", agentId ?? "operator", task.title));

      // Notify the assigned agent if there are notes
      if (notes && task.assignedTo) {
        const msg: MailboxMessage = {
          id: randomUUID(),
          teamId,
          fromAgentId: agentId ?? "operator",
          toAgentId: task.assignedTo,
          subject: `Plan approved: ${task.title}`,
          body: `Your plan for "${task.title}" has been approved.\n\nNotes: ${notes}\n\nYou may now call task_claim to proceed.`,
          sentAt: new Date().toISOString(),
          readBy: [],
        };

        const messages = await listMessages(teamId);
        messages.push(msg);
        await saveMessages(teamId, messages);
      }

      return {
        content: [{
          type: "text",
          text: JSON.stringify({ approved: true, taskId, assignedTo: task.assignedTo }),
        }],
      };
    },
  };
}
