import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { createTeamService } from "./src/service.js";
import { listTeams } from "./src/registry.js";

const teamOrchestration = {
  id: "team-orchestration",
  name: "Team Orchestration",
  description: "First-class agent team coordination with task lists and messaging",
  version: "0.1.0",

  register(api: OpenClawPluginApi) {
    // Background service -- ensures storage directory exists
    api.registerService(createTeamService());

    // Health check -- callable from UI or CLI over WS
    api.registerGatewayMethod("team.ping", async ({ respond }) => {
      const teams = await listTeams();
      respond(true, { ok: true, teamCount: teams.length });
    });
  },
};

export default teamOrchestration;
