import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { emptyPluginConfigSchema } from "openclaw/plugin-sdk";
import { createTeamService } from "./src/service.js";
import { listTeams, getTeam, listTasks, saveTasks, listMessages, saveMessages } from "./src/registry.js";

// Tool factories
import { createTeamCreateTool } from "./src/tools/team-create.js";
import { createTeamListTool } from "./src/tools/team-list.js";
import { createTeamStatusTool } from "./src/tools/team-status.js";
import { createTeamRunTool } from "./src/tools/team-run.js";
import { createTaskAddTool } from "./src/tools/task-add.js";
import { createTaskClaimTool } from "./src/tools/task-claim.js";
import { createTaskCompleteTool } from "./src/tools/task-complete.js";
import { createTaskFailTool } from "./src/tools/task-fail.js";
import { createTeammateMessageTool } from "./src/tools/teammate-message.js";
import { createTeammateBroadcastTool } from "./src/tools/teammate-broadcast.js";
import { createTeammateInboxTool } from "./src/tools/teammate-inbox.js";
import { createTaskSubmitPlanTool } from "./src/tools/task-submit-plan.js";
import { createTaskApprovePlanTool } from "./src/tools/task-approve-plan.js";
import { createTaskRejectPlanTool } from "./src/tools/task-reject-plan.js";
import { teamsHttpHandler } from "./src/http-handler.js";

const teamOrchestration = {
  id: "team-orchestration",
  name: "Team Orchestration",
  description: "First-class agent team coordination with task lists and messaging",
  version: "0.1.0",
  configSchema: emptyPluginConfigSchema(),

  register(api: OpenClawPluginApi) {
    // Background service -- ensures storage directory exists
    api.registerService(createTeamService());

    // --- Agent tools (factory pattern for agentId access) ---
    api.registerTool((ctx) => createTeamCreateTool());
    api.registerTool((ctx) => createTeamListTool());
    api.registerTool((ctx) => createTeamStatusTool());
    api.registerTool((ctx) => createTeamRunTool());
    api.registerTool((ctx) => createTaskAddTool(ctx.agentId));
    api.registerTool((ctx) => createTaskClaimTool(ctx.agentId));
    api.registerTool((ctx) => createTaskCompleteTool());
    api.registerTool((ctx) => createTaskFailTool());

    // --- Mailbox tools ---
    api.registerTool((ctx) => createTeammateMessageTool(ctx.agentId));
    api.registerTool((ctx) => createTeammateBroadcastTool(ctx.agentId));
    api.registerTool((ctx) => createTeammateInboxTool(ctx.agentId));

    // --- Plan approval tools ---
    api.registerTool((ctx) => createTaskSubmitPlanTool(ctx.agentId));
    api.registerTool((ctx) => createTaskApprovePlanTool(ctx.agentId));
    api.registerTool((ctx) => createTaskRejectPlanTool(ctx.agentId));

    // --- HTTP handler (serves UI dashboard) ---
    api.registerHttpHandler(teamsHttpHandler);

    // --- Gateway methods (callable from UI over WS) ---
    api.registerGatewayMethod("team.ping", async ({ respond }) => {
      const teams = await listTeams();
      respond(true, { ok: true, teamCount: teams.length });
    });

    api.registerGatewayMethod("team.list", async ({ respond }) => {
      const teams = await listTeams();
      respond(true, teams);
    });

    api.registerGatewayMethod("team.get", async ({ params, respond }) => {
      const { teamId } = params as { teamId: string };
      const team = await getTeam(teamId);
      if (!team) { respond(false, { error: "not_found" }); return; }
      const tasks = await listTasks(teamId);
      const messages = await listMessages(teamId);
      respond(true, { team, tasks, messages: messages.slice(-50) });
    });

    api.registerGatewayMethod("team.tasks", async ({ params, respond }) => {
      const { teamId } = params as { teamId: string };
      const tasks = await listTasks(teamId);
      respond(true, tasks);
    });

    api.registerGatewayMethod("team.messages", async ({ params, respond }) => {
      const { teamId, limit } = params as { teamId: string; limit?: number };
      const msgs = await listMessages(teamId);
      respond(true, msgs.slice(-(limit ?? 50)));
    });

    // Plan approval from UI (human operator -- no agent identity)
    api.registerGatewayMethod("team.approvePlan", async ({ params, respond }) => {
      const { taskId, teamId, notes } = params as { taskId: string; teamId: string; notes?: string };
      const tasks = await listTasks(teamId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task || task.status !== "planning") {
        respond(false, { error: "invalid", message: "Task not found or not in planning status." });
        return;
      }
      task.status = "approved";
      task.planApprovedBy = "operator";
      await saveTasks(teamId, tasks);

      if (notes && task.assignedTo) {
        const { randomUUID } = await import("crypto");
        const msg = {
          id: randomUUID(),
          teamId,
          fromAgentId: "operator",
          toAgentId: task.assignedTo,
          subject: `Plan approved: ${task.title}`,
          body: `Your plan has been approved by the operator.\n\nNotes: ${notes}`,
          sentAt: new Date().toISOString(),
          readBy: [] as string[],
        };
        const msgs = await listMessages(teamId);
        msgs.push(msg);
        await saveMessages(teamId, msgs);
      }

      respond(true, { approved: true, taskId });
    });

    api.registerGatewayMethod("team.rejectPlan", async ({ params, respond }) => {
      const { taskId, teamId, reason } = params as { taskId: string; teamId: string; reason: string };
      const tasks = await listTasks(teamId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task || task.status !== "planning") {
        respond(false, { error: "invalid", message: "Task not found or not in planning status." });
        return;
      }
      const submitter = task.assignedTo;
      task.status = "pending";
      task.plan = undefined;
      task.assignedTo = undefined;
      await saveTasks(teamId, tasks);

      if (submitter) {
        const { randomUUID } = await import("crypto");
        const msg = {
          id: randomUUID(),
          teamId,
          fromAgentId: "operator",
          toAgentId: submitter,
          subject: `Plan rejected: ${task.title}`,
          body: `Your plan was rejected by the operator.\n\nReason: ${reason}`,
          sentAt: new Date().toISOString(),
          readBy: [] as string[],
        };
        const msgs = await listMessages(teamId);
        msgs.push(msg);
        await saveMessages(teamId, msgs);
      }

      respond(true, { rejected: true, taskId });
    });
  },
};

export default teamOrchestration;
