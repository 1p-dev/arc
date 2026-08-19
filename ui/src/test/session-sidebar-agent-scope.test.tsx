/** @vitest-environment jsdom */

import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALL_PROJECTS_SIDEBAR_AGENT_SCOPE_KEY,
  readSidebarAgentSelection,
  writeSidebarAgentSelection,
} from "@/lib/sidebar-agent-scope";

const state = vi.hoisted(() => ({
  enabled: true,
  allProjects: false,
  lastProjectId: "project-a",
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: state.enabled,
    allProjects: state.allProjects,
    lastProjectId: state.lastProjectId,
  }),
}));

import { SessionProvider, useSession } from "@/contexts/SessionContext";

function wrapper({ children }: { children: ReactNode }) {
  return <SessionProvider>{children}</SessionProvider>;
}

describe("chat resets and the sidebar agent scope", () => {
  beforeEach(() => {
    localStorage.clear();
    state.enabled = true;
    state.allProjects = false;
    state.lastProjectId = "project-a";
    window.history.replaceState({}, "", "/dashboard");
  });

  it("keeps the intentional all-agents scope for an ordinary new chat", () => {
    writeSidebarAgentSelection("project-a", null);
    const { result } = renderHook(() => useSession(), { wrapper });

    expect(result.current.selectedAgentId).toBeNull();

    act(() => result.current.resetChat());

    expect(result.current.selectedAgentId).toBeNull();
    expect(readSidebarAgentSelection("project-a")).toBeNull();
  });

  it("changes the scope for an explicitly agent-specific new chat", () => {
    writeSidebarAgentSelection("project-a", null);
    const { result } = renderHook(() => useSession(), { wrapper });

    act(() => result.current.resetChat("travel"));

    expect(result.current.selectedAgentId).toBe("travel");
    expect(readSidebarAgentSelection("project-a")).toBe("travel");
  });

  it("keeps the established main fallback for a specific scope", () => {
    writeSidebarAgentSelection("project-a", "travel");
    const { result } = renderHook(() => useSession(), { wrapper });

    act(() => result.current.resetChat());

    expect(result.current.selectedAgentId).toBe("main");
    expect(readSidebarAgentSelection("project-a")).toBe("main");
  });

  it("keeps an independent agent selection for All projects and restores the project", () => {
    writeSidebarAgentSelection("project-a", "travel");
    writeSidebarAgentSelection(ALL_PROJECTS_SIDEBAR_AGENT_SCOPE_KEY, null);
    const { result, rerender } = renderHook(() => useSession(), { wrapper });

    expect(result.current.selectedAgentId).toBe("travel");

    state.allProjects = true;
    rerender();
    expect(result.current.selectedAgentId).toBeNull();

    act(() => result.current.setSelectedAgentId("main"));
    expect(readSidebarAgentSelection(ALL_PROJECTS_SIDEBAR_AGENT_SCOPE_KEY)).toBe("main");
    expect(readSidebarAgentSelection("project-a")).toBe("travel");

    state.allProjects = false;
    rerender();
    expect(result.current.selectedAgentId).toBe("travel");
  });

  it("uses the legacy concrete key when Projects is disabled", () => {
    state.enabled = false;
    state.allProjects = true;
    writeSidebarAgentSelection("project-a", "travel");
    writeSidebarAgentSelection(ALL_PROJECTS_SIDEBAR_AGENT_SCOPE_KEY, "main");

    const { result } = renderHook(() => useSession(), { wrapper });

    expect(result.current.selectedAgentId).toBe("travel");
  });
});
