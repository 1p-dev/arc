/** @vitest-environment jsdom */

import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  readSidebarAgentSelection,
  writeSidebarAgentSelection,
} from "@/lib/sidebar-agent-scope";

const state = vi.hoisted(() => ({
  selectedProjectId: "project-a",
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ selectedProjectId: state.selectedProjectId }),
}));

import { SessionProvider, useSession } from "@/contexts/SessionContext";

function wrapper({ children }: { children: ReactNode }) {
  return <SessionProvider>{children}</SessionProvider>;
}

describe("chat resets and the sidebar agent scope", () => {
  beforeEach(() => {
    localStorage.clear();
    state.selectedProjectId = "project-a";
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
});
