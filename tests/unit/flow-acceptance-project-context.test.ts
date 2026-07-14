import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  startArtifactRun: vi.fn(),
  getRun: vi.fn(),
  listEvents: vi.fn(),
}));

vi.mock("../../plugin/src/flowArtifactRunner.js", () => ({
  startArtifactRun: mocks.startArtifactRun,
  stopArtifactRun: vi.fn(),
  vendorRuntimeIntoFlow: vi.fn(),
  instantiateAgentFlowArtifact: vi.fn(),
}));

vi.mock("../../plugin/src/flowRegistry.js", () => ({
  appendRuntimeEvent: vi.fn(),
  clearRuns: vi.fn(),
  countRuns: vi.fn(),
  getRun: mocks.getRun,
  listEvents: mocks.listEvents,
  listRuns: vi.fn(),
  newId: vi.fn(() => "test-id"),
  saveRunResult: vi.fn(),
}));

vi.mock("../../plugin/src/subagentRuntimeFallback.js", () => ({
  createLoopbackGatewaySubagentBackend: vi.fn(),
  createPluginSubagentBackend: vi.fn(),
  shouldFallbackToLoopbackSubagent: vi.fn(),
}));

import { DEFAULT_PROJECT_ID } from "../../plugin/src/projects.js";
import { runAcceptanceSmoke } from "../../plugin/src/flowRuntimeGateway.js";

beforeEach(() => {
  mocks.startArtifactRun.mockReset().mockResolvedValue({ id: "validation-run" });
  mocks.getRun.mockReset().mockReturnValue({
    id: "validation-run",
    status: "completed",
    terminalReason: null,
  });
  mocks.listEvents.mockReset().mockReturnValue([]);
});

describe("Flowdown acceptance project context", () => {
  it("always starts validation smoke in Default Project", async () => {
    await runAcceptanceSmoke({
      workspaceId: "workspace",
      flowName: "shared-flow",
      flowPath: "C:/flows/shared-flow/FLOW.md",
      artifact: { command: process.execPath },
      smokeInput: {},
    });

    expect(mocks.startArtifactRun).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: "workspace",
      flowName: "shared-flow",
      projectId: DEFAULT_PROJECT_ID,
      agentId: "passthrough",
      triggeredBy: { kind: "validation", ref: "flow.build.acceptance_smoke" },
    }));
  });
});
