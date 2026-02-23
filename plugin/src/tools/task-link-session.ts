import { TaskLinkSessionInput } from "../tool-schemas.js";
import { listTasks, saveTasks, appendActivity, buildActivity } from "../registry.js";

export function createTaskLinkSessionTool(agentId?: string, ctxSessionKey?: string) {
  return {
    name: "task_link_session",
    label: "Link Session",
    description:
      "Link the current OpenClaw session to a task. This lets the UI show the live transcript for the task.",
    parameters: TaskLinkSessionInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, teamId, sessionKey: explicitKey } = params as {
        taskId: string;
        teamId: string;
        sessionKey?: string;
      };

      const resolvedKey = explicitKey ?? ctxSessionKey;
      if (!resolvedKey) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({ error: "no_session", message: "No session key available. Provide one explicitly." }),
          }],
        };
      }

      const tasks = await listTasks(teamId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Task ${taskId} not found.` }) }],
        };
      }

      task.sessionKey = resolvedKey;
      await saveTasks(teamId, tasks);
      await appendActivity(teamId, buildActivity(teamId, taskId, "session_linked", agentId ?? "unknown", `Session linked: ${resolvedKey}`, resolvedKey));

      return {
        content: [{ type: "text", text: JSON.stringify({ linked: true, taskId, sessionKey: resolvedKey }) }],
      };
    },
  };
}
