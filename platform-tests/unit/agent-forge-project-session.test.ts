import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createAgentFromSpec: vi.fn(),
  resolveCreationProjectIds: vi.fn((_params: { projectId?: unknown; sessionKey?: string }): string[] => [
    "project-client",
  ]),
  assignInitialSessionProject: vi.fn(),
}));

vi.mock("../../runtime/src/agents/forge/create-agent-from-spec.js", () => ({
  createAgentFromSpec: mocks.createAgentFromSpec,
}));

// Doubles follow the code: these modules moved into the runtime and import
// their dependencies directly, so a double on the seam is inert.
vi.mock("../../runtime/src/projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("player-one/plugin-sdk/projects")>()),
  resolveCreationProjectIds: mocks.resolveCreationProjectIds,
}));

vi.mock("../../runtime/src/sessions/session-project-change.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  assignInitialSessionProject: mocks.assignInitialSessionProject,
}));

import { createAgentForgeTool } from "../../runtime/src/agents/tools/agent-forge-tool.js";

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

async function runForge(extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const result = await createAgentForgeTool("agent:main:aa:forge-client", { refreshSkillIndex: async () => ({ count: 0 }) }).execute(
    "call-forge",
    { name: "Analyst", roleBody: "# Role\nAnalyse.", ...extra },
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

  // `project_id` is gone from the schema and the handler (#629). Nothing
  // refuses one -- these schemas allow unknown properties, so a model that
  // still emits it gets no error -- but it must never reach the resolver, which
  // is the only thing that decides where the agent is filed.
  it("does not forward a project_id from the arguments", async () => {
    const result = await runForge({ project_id: "Somewhere Else" });

    expect(mocks.resolveCreationProjectIds).toHaveBeenCalledWith({
      sessionKey: "agent:main:aa:forge-client",
    });
    const [args] = mocks.resolveCreationProjectIds.mock.calls[0] as [
      { projectId?: unknown; sessionKey?: string },
    ];
    expect(args).not.toHaveProperty("projectId", "Somewhere Else");
    expect(mocks.createAgentFromSpec).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ projectIds: ["project-client"] }),
    );
    expect(result).toMatchObject({ created: true });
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
