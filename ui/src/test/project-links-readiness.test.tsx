/** @vitest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  listProjectMemberIds: vi.fn(),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: true, selectedProjectId: "project-a" }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({
    status: "connected",
    onStatus: () => () => {},
    on: () => () => {},
  }),
}));

vi.mock("@/monitors/projects", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/monitors/projects")>();
  return { ...actual, listProjectMemberIds: state.listProjectMemberIds };
});

import { useProjectScopedAgentsState } from "@/hooks/useProjectLinks";

describe("project-scoped agent readiness", () => {
  it("keeps the fail-open list unready and shares the membership request", async () => {
    let resolveMembership!: (value: {
      entityIds: string[];
      linkedEntityIds: string[];
    }) => void;
    state.listProjectMemberIds.mockReturnValue(new Promise((resolve) => {
      resolveMembership = resolve;
    }));
    const allAgents = [{ id: "main" }, { id: "project-agent" }, { id: "other" }];

    const { result } = renderHook(() => ({
      first: useProjectScopedAgentsState(allAgents),
      second: useProjectScopedAgentsState(allAgents),
    }));

    expect(result.current.first.ready).toBe(false);
    expect(result.current.second.ready).toBe(false);
    expect(result.current.first.agents).toEqual(allAgents);
    expect(state.listProjectMemberIds).toHaveBeenCalledOnce();

    act(() => {
      resolveMembership({
        entityIds: ["main", "project-agent"],
        linkedEntityIds: ["main", "project-agent", "other"],
      });
    });

    await waitFor(() => expect(result.current.first.ready).toBe(true));
    expect(result.current.first.agents).toEqual([{ id: "main" }, { id: "project-agent" }]);
    expect(result.current.second.agents).toEqual([{ id: "main" }, { id: "project-agent" }]);
    expect(state.listProjectMemberIds).toHaveBeenCalledWith(
      expect.anything(),
      "project-a",
      "agent",
    );
  });
});
