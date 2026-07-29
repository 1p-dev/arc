/** @vitest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react";
import { useEffect, useMemo, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { resolveSidebarAgentScope } from "@/lib/sidebar-agent-scope";

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    onStatus: () => () => {},
    on: () => () => {},
  },
  listProjectMemberIds: vi.fn(),
  selectedProjectId: "project-a",
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: true, selectedProjectId: state.selectedProjectId }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
}));

vi.mock("@/monitors/projects", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/monitors/projects")>();
  return { ...actual, listProjectMemberIds: state.listProjectMemberIds };
});

import {
  filterEntitiesForProject,
  useProjectLinksState,
  useProjectScopedAgentsState,
} from "@/hooks/useProjectLinks";

function useSidebarSelectionHarness(agents: Array<{ id: string }>) {
  const scoped = useProjectScopedAgentsState(agents);
  const projectId = state.selectedProjectId;
  const restoredAgentId = projectId === "project-a" ? "project-agent" : "main";
  const [selection, setSelection] = useState({
    projectId,
    agentId: restoredAgentId as string | null,
  });
  const selectedAgentId = selection.projectId === projectId
    ? selection.agentId
    : restoredAgentId;
  const scope = resolveSidebarAgentScope(scoped.agents, selectedAgentId, scoped.ready);

  useEffect(() => {
    if (!scoped.ready || !selectedAgentId || scope.agentId) return;
    setSelection({
      projectId,
      agentId: scoped.agents.some((agent) => agent.id === "main") ? "main" : null,
    });
  }, [projectId, scope.agentId, scoped.agents, scoped.ready, selectedAgentId]);

  return { scope, scoped, selectedAgentId };
}

function useContactListsHarness(lists: Array<{ id: string }>) {
  const projectId = state.selectedProjectId;
  const { membership, ready } = useProjectLinksState("contact_list");
  const scopedLists = useMemo(
    () => ready
      ? filterEntitiesForProject(lists, membership, true, projectId)
      : [],
    [lists, membership, projectId, ready],
  );
  return { lists: scopedLists, ready };
}

describe("project-scoped agent readiness", () => {
  it("keeps agent and contact scopes unready while a project switch loads", async () => {
    type MembershipResult = {
      entityIds: string[];
      linkedEntityIds: string[];
    };
    const resolvers = new Map<string, (value: MembershipResult) => void>();
    state.selectedProjectId = "project-a";
    state.listProjectMemberIds
      .mockReset()
      .mockImplementation((
        _gateway: unknown,
        projectId: string,
        entityType: string,
      ) => new Promise((resolve) => {
        resolvers.set(`${entityType}:${projectId}`, resolve);
      }));
    const allAgents = [{ id: "main" }, { id: "project-agent" }, { id: "other" }];
    const allLists = [{ id: "list-a" }, { id: "list-b" }];

    const { result, rerender } = renderHook(() => ({
      first: useSidebarSelectionHarness(allAgents),
      second: useProjectScopedAgentsState(allAgents),
      contacts: useContactListsHarness(allLists),
    }));

    expect(result.current.first.scoped.ready).toBe(false);
    expect(result.current.second.ready).toBe(false);
    expect(result.current.contacts).toEqual({ lists: [], ready: false });
    expect(result.current.first.scoped.agents).toEqual(allAgents);
    expect(state.listProjectMemberIds).toHaveBeenCalledTimes(2);

    act(() => {
      resolvers.get("agent:project-a")?.({
        entityIds: ["project-agent"],
        linkedEntityIds: ["main", "project-agent", "other"],
      });
      resolvers.get("contact_list:project-a")?.({
        entityIds: ["list-a"],
        linkedEntityIds: ["list-a", "list-b"],
      });
    });

    await waitFor(() => {
      expect(result.current.first.scoped.ready).toBe(true);
      expect(result.current.contacts.ready).toBe(true);
    });
    expect(result.current.first.scoped.agents).toEqual([{ id: "project-agent" }]);
    expect(result.current.second.agents).toEqual([{ id: "project-agent" }]);
    expect(result.current.contacts.lists).toEqual([{ id: "list-a" }]);
    expect(state.listProjectMemberIds).toHaveBeenCalledWith(
      expect.anything(),
      "project-a",
      "agent",
    );

    act(() => {
      state.selectedProjectId = "project-b";
      rerender();
    });

    expect(result.current.first.scoped.ready).toBe(false);
    expect(result.current.second.ready).toBe(false);
    expect(result.current.contacts).toEqual({ lists: [], ready: false });
    expect(result.current.first.scoped.agents).toEqual(allAgents);
    expect(result.current.first.selectedAgentId).toBe("main");
    expect(state.listProjectMemberIds).toHaveBeenCalledTimes(4);

    act(() => {
      resolvers.get("agent:project-b")?.({
        entityIds: ["main", "other"],
        linkedEntityIds: ["main", "project-agent", "other"],
      });
      resolvers.get("contact_list:project-b")?.({
        entityIds: ["list-b"],
        linkedEntityIds: ["list-a", "list-b"],
      });
    });

    await waitFor(() => {
      expect(result.current.first.scoped.ready).toBe(true);
      expect(result.current.contacts.ready).toBe(true);
    });
    expect(result.current.first.scoped.agents).toEqual([{ id: "main" }, { id: "other" }]);
    expect(result.current.second.agents).toEqual([{ id: "main" }, { id: "other" }]);
    expect(result.current.first.selectedAgentId).toBe("main");
    expect(result.current.contacts.lists).toEqual([{ id: "list-b" }]);
  });
});
