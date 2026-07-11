import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runFlowBuild: vi.fn(),
  ensureEntityLinked: vi.fn(),
  resolveCreationProjectIds: vi.fn(),
}));

vi.mock("../../plugin/src/flowRuntimeGateway.js", () => ({
  runFlowBuild: mocks.runFlowBuild,
}));

vi.mock("../../plugin/src/projects.js", () => ({
  ensureEntityLinked: mocks.ensureEntityLinked,
  flowProjectEntityId: (workspaceId: string, flowName: string) => `${workspaceId}::${flowName}`,
}));

vi.mock("../../plugin/src/tools/project-context.js", () => ({
  resolveCreationProjectIds: mocks.resolveCreationProjectIds,
}));

import { createFlowBuildTool } from "../../plugin/src/runtime/flowBuildTool.js";

const VALID_BUILD = {
  workspaceId: "workspace-projects",
  flowName: "daily-brief",
  flowPath: "C:/flows/daily-brief/FLOW.md",
};

beforeEach(() => {
  mocks.runFlowBuild.mockReset().mockResolvedValue({
    build: { id: "build-1" },
    acceptance: { ok: true },
    triggers: [],
  });
  mocks.ensureEntityLinked.mockReset();
  mocks.resolveCreationProjectIds.mockReset().mockReturnValue(["project-a"]);
});

describe("flow_build project membership", () => {
  it("links an accepted flow to an explicit project", async () => {
    const tool = createFlowBuildTool("agent:main:aa:flow-chat");
    const result = await tool.execute("call-1", { ...VALID_BUILD, project_id: "project-a" });

    expect(result.status).toBe("ok");
    expect(mocks.resolveCreationProjectIds).toHaveBeenCalledWith({
      projectId: "project-a",
      sessionKey: "agent:main:aa:flow-chat",
    });
    expect(mocks.ensureEntityLinked).toHaveBeenCalledWith(
      "flow",
      "workspace-projects::daily-brief",
      ["project-a"],
    );
  });

  it("uses chat inheritance when project_id is omitted", async () => {
    mocks.resolveCreationProjectIds.mockReturnValue(["project-from-chat"]);
    const tool = createFlowBuildTool("agent:main:aa:flow-chat");
    await tool.execute("call-2", VALID_BUILD);

    expect(mocks.resolveCreationProjectIds).toHaveBeenCalledWith({
      projectId: undefined,
      sessionKey: "agent:main:aa:flow-chat",
    });
    expect(mocks.ensureEntityLinked).toHaveBeenCalledWith(
      "flow",
      "workspace-projects::daily-brief",
      ["project-from-chat"],
    );
  });

  it("does not link a flow when its build fails", async () => {
    mocks.runFlowBuild.mockRejectedValueOnce(new Error("smoke failed"));
    const tool = createFlowBuildTool("agent:main:aa:flow-chat");
    const result = await tool.execute("call-3", VALID_BUILD);

    expect(result).toMatchObject({ status: "error", error: "flow_build_failed" });
    expect(mocks.ensureEntityLinked).not.toHaveBeenCalled();
  });
});
