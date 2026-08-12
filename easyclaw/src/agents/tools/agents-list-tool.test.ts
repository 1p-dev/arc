import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { createAgentsListTool } from "./agents-list-tool.js";

function readJsonResult(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
  const text = content.find((entry) => entry.type === "text")?.text;
  if (!text) throw new Error("agents_list returned no JSON text");
  return JSON.parse(text) as Record<string, unknown>;
}

describe("agents_list Project scope", () => {
  it("returns only allowed agents that belong to the caller's Project", async () => {
    const cfg = {
      agents: {
        defaults: { subagents: { allowAgents: ["*"] } },
        list: [
          { id: "coordinator", name: "Coordinator" },
          { id: "project-worker", name: "Project worker" },
          { id: "other-worker", name: "Other worker" },
        ],
      },
    } as OpenClawConfig;
    const tool = createAgentsListTool(
      { agentSessionKey: "agent:coordinator:subagent:job-project-run" },
      {
        loadConfig: () => cfg,
        getSessionProjectId: () => "project-a",
        projectMembershipSet: (projectId, entityType) => {
          expect(projectId).toBe("project-a");
          expect(entityType).toBe("agent");
          return new Set(["coordinator", "project-worker"]);
        },
      },
    );

    const payload = readJsonResult(await tool.execute("test", {}));

    expect(payload.projectId).toBe("project-a");
    expect(payload.requester).toBe("coordinator");
    expect(payload.agents).toEqual([
      { id: "coordinator", name: "Coordinator", configured: true },
      { id: "project-worker", name: "Project worker", configured: true },
    ]);
  });

  it("intersects explicit allowlists with Project membership and registration", async () => {
    const cfg = {
      agents: {
        defaults: {
          subagents: { allowAgents: ["project-worker", "other-worker", "ghost"] },
        },
        list: [{ id: "coordinator" }, { id: "project-worker" }, { id: "other-worker" }],
      },
    } as OpenClawConfig;
    const tool = createAgentsListTool(
      { agentSessionKey: "agent:coordinator:subagent:job-project-run" },
      {
        loadConfig: () => cfg,
        getSessionProjectId: () => "project-a",
        projectMembershipSet: () => new Set(["coordinator", "project-worker", "ghost"]),
      },
    );

    const payload = readJsonResult(await tool.execute("test", {}));

    expect((payload.agents as Array<{ id: string }>).map((agent) => agent.id)).toEqual([
      "coordinator",
      "project-worker",
    ]);
  });
});
