import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  projectId: "project-one",
  request: vi.fn(),
  getNamedWorkspace: vi.fn(),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: true, selectedProjectId: state.projectId }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: state.request }),
}));

vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => ({ getNamedWorkspace: state.getNamedWorkspace }),
}));

import { useFlowdownLintAndCaps } from "@/components/flowdown/useFlowdownLintAndCaps";

describe("Flowdown project lint request", () => {
  beforeEach(() => {
    state.projectId = "project-one";
    state.request.mockReset().mockResolvedValue({ ok: true, payload: {} });
    state.getNamedWorkspace.mockReset().mockResolvedValue({
      workspace: { localPath: "/workspace" },
    });
  });

  it("sends the selected project to the lint gateway and refreshes after a project change", async () => {
    const { rerender } = renderHook(() =>
      useFlowdownLintAndCaps("workspace-one", "flows/example/FLOW.md", 1),
    );

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("flowdown.lint", expect.objectContaining({
        projectId: "project-one",
      }));
    });

    state.projectId = "project-two";
    rerender();
    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("flowdown.lint", expect.objectContaining({
        projectId: "project-two",
      }));
    });
  });
});
