/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import {
  SIDEBAR_PROJECT_SCOPE_STORAGE_KEY,
  readSidebarProjectScope,
  resolveSidebarAllProjects,
  useSidebarProjectScope,
  writeSidebarProjectScope,
} from "@/lib/sidebar-project-scope";

describe("sidebar project scope", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("defaults to spanning all projects when nothing is stored", () => {
    expect(readSidebarProjectScope()).toBe("all");
  });

  it("persists explicit project and all-projects choices and notifies hook subscribers", () => {
    const { result } = renderHook(() => useSidebarProjectScope());
    expect(result.current).toBe("all");

    act(() => {
      writeSidebarProjectScope("project");
    });
    expect(result.current).toBe("project");
    expect(localStorage.getItem(SIDEBAR_PROJECT_SCOPE_STORAGE_KEY)).toBe("project");

    act(() => {
      writeSidebarProjectScope("all");
    });
    expect(result.current).toBe("all");
    expect(localStorage.getItem(SIDEBAR_PROJECT_SCOPE_STORAGE_KEY)).toBe("all");
  });

  it("treats unknown stored values as the all-projects default", () => {
    localStorage.setItem(SIDEBAR_PROJECT_SCOPE_STORAGE_KEY, "unexpected");
    expect(readSidebarProjectScope()).toBe("all");
  });

  it("resolves sidebarAllProjects independently of concrete app-wide ProjectContext", () => {
    expect(
      resolveSidebarAllProjects({
        projectsEnabled: true,
        contextAllProjects: false,
        sidebarScopeMode: "all",
      }),
    ).toBe(true);

    expect(
      resolveSidebarAllProjects({
        projectsEnabled: true,
        contextAllProjects: false,
        sidebarScopeMode: "project",
      }),
    ).toBe(false);

    expect(
      resolveSidebarAllProjects({
        projectsEnabled: true,
        contextAllProjects: true,
        sidebarScopeMode: "project",
      }),
    ).toBe(true);

    expect(
      resolveSidebarAllProjects({
        projectsEnabled: false,
        contextAllProjects: false,
        sidebarScopeMode: "project",
      }),
    ).toBe(true);

    expect(
      resolveSidebarAllProjects({
        projectsEnabled: true,
        contextAllProjects: false,
        sidebarScopeMode: "all",
        isSidekick: true,
      }),
    ).toBe(false);
  });
});
