import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createAgentFromSpec: vi.fn(),
  resolveCreationProjectIds: vi.fn(() => ["project-client"]),
  assignInitialSessionProject: vi.fn(),
}));

vi.mock("../../plugin/src/forge/create-agent-from-spec.js", () => ({
  createAgentFromSpec: mocks.createAgentFromSpec,
}));

vi.mock("../../plugin/src/tools/project-context.js", () => ({
  resolveCreationProjectIds: mocks.resolveCreationProjectIds,
}));

vi.mock("../../plugin/src/session-project-change.js", () => ({
  assignInitialSessionProject: mocks.assignInitialSessionProject,
}));

import { createAgentForgeTool } from "../../plugin/src/tools/agent-forge.js";

function success(welcomeMeeting: boolean) {
  return {
    ok: true as const,
    agentId: "analyst",
    workspaceDir: "/agents/analyst",
    applied: {
      welcomeMeeting,
      forceLoaded: [],
      installedSkills: [],
      knowledgeWritten: [],
      examplePromptsWritten: [],
    },
  };
}

async function runForge(): Promise<Record<string, unknown>> {
  const result = await createAgentForgeTool("agent:main:aa:forge-client").execute(
    "call-forge",
    { name: "Analyst", roleBody: "# Role\nAnalyse." },
  );
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

describe("agent_forge Project sessions", () => {
  beforeEach(() => {
    mocks.createAgentFromSpec.mockReset();
    mocks.createAgentFromSpec.mockResolvedValue(success(true));
    mocks.resolveCreationProjectIds.mockClear();
    mocks.assignInitialSessionProject.mockReset();
  });

  it("inherits the creating chat's Project and stamps the fixed welcome chat", async () => {
    const result = await runForge();

    expect(mocks.resolveCreationProjectIds).toHaveBeenCalledWith({
      projectId: undefined,
      sessionKey: "agent:main:aa:forge-client",
    });
    expect(mocks.createAgentFromSpec).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Analyst" }),
      expect.objectContaining({ projectIds: ["project-client"] }),
    );
    expect(mocks.assignInitialSessionProject).toHaveBeenCalledWith(
      "agent:analyst:aa:welcome",
      "project-client",
    );
    expect(result).toMatchObject({
      created: true,
      welcomeMeeting: true,
      welcomeUrl: "/chat/agent/analyst/aa/welcome",
    });
  });

  it("keeps the created agent usable when welcome-chat assignment fails", async () => {
    mocks.assignInitialSessionProject.mockImplementation(() => {
      throw new Error("session already started");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const result = await runForge();

    expect(result.created).toBe(true);
    expect(result).not.toHaveProperty("welcomeUrl");
    expect(result.warnings).toEqual([
      "The agent was created, but its first-meeting chat could not be assigned to the Project. Use the regular chat link instead.",
    ]);
    warn.mockRestore();
  });
});
