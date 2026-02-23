import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { createTeamService } from "./src/service.js";
import { listTeams, getTeam, listTasks, listMessages } from "./src/registry.js";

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
import { teamsHttpHandler } from "./src/http-handler.js";

const teamOrchestration = {
  id: "team-orchestration",
  name: "Team Orchestration",
  description: "First-class agent team coordination with task lists and messaging",
  version: "0.1.0",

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
  },
};

export default teamOrchestration;
