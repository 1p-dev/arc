/** @vitest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  bulkProjectLinks: vi.fn(),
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
  return { ...actual, bulkProjectLinks: state.bulkProjectLinks };
});

import { useProjectScopedAgentsState } from "@/hooks/useProjectLinks";

describe("project-scoped agent readiness", () => {
  it("keeps the fail-open list marked unready until membership settles", async () => {
    let resolveMembership!: (value: Record<string, string[]>) => void;
    state.bulkProjectLinks.mockReturnValue(new Promise((resolve) => {
      resolveMembership = resolve;
    }));
    const allAgents = [{ id: "main" }, { id: "project-agent" }, { id: "other" }];

    const { result } = renderHook(() => useProjectScopedAgentsState(allAgents));

    expect(result.current.ready).toBe(false);
    expect(result.current.agents).toEqual(allAgents);

    act(() => {
      resolveMembership({
        main: ["project-a"],
        "project-agent": ["project-a"],
        other: ["project-b"],
      });
    });

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.agents).toEqual([{ id: "main" }, { id: "project-agent" }]);
  });
});
