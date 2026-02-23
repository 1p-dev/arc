import { TaskClaimInput } from "../tool-schemas.js";
import { getTeam, listTasks, saveTasks, appendActivity, buildActivity } from "../registry.js";

export function createTaskClaimTool(agentId?: string, ctxSessionKey?: string) {
  return {
    name: "task_claim",
    label: "Claim Task",
    description:
      "Claim a pending task. Blocks if dependency tasks are not done. Returns the updated task or a blocked status.",
    parameters: TaskClaimInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, teamId } = params as { taskId: string; teamId: string };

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

      // Plan approval check
      if (team.config.planApproval && task.status === "pending") {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "plan_required",
              message: "This team requires a plan submission before claiming. Use task_submit_plan first.",
              taskId,
            }),
          }],
        };
      }

      // Status check -- allow "pending" (no plan approval) or "approved" (with plan approval)
      if (task.status !== "pending" && task.status !== "approved") {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "invalid_status", message: `Task is in "${task.status}" status; only pending or approved tasks can be claimed.` }) }],
        };
      }

      // Dependency check
      if (task.dependsOn.length > 0) {
        const waiting = task.dependsOn.filter((depId) => {
          const dep = tasks.find((t) => t.id === depId);
          return !dep || dep.status !== "done";
        });
        if (waiting.length > 0) {
          return {
            content: [{ type: "text", text: JSON.stringify({ blocked: true, waitingOn: waiting }) }],
          };
        }
      }

      task.status = "claimed";
      task.assignedTo = agentId ?? "unknown";
      task.claimedAt = new Date().toISOString();
      if (ctxSessionKey) task.sessionKey = ctxSessionKey;
      await saveTasks(teamId, tasks);
      await appendActivity(teamId, buildActivity(teamId, taskId, "claimed", agentId ?? "unknown", task.title, ctxSessionKey));

      return {
        content: [{ type: "text", text: JSON.stringify(task, null, 2) }],
      };
    },
  };
}
