/** @vitest-environment jsdom */

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  sidebarAutoCollapseScope,
  useSidebarRailState,
} from "@/hooks/useSidebarRailState";

describe("sidebar route collapse", () => {
  it("targets job details but not the jobs list", () => {
    expect(sidebarAutoCollapseScope("/jobs")).toBeNull();
    expect(sidebarAutoCollapseScope("/jobs/job-1/team")).toBe("job-detail");
    expect(sidebarAutoCollapseScope("/jobs/job-1/tasks")).toBe("job-detail");
  });

  it("collapses on a job detail, reveals on interaction, and restores on exit", () => {
    const { result, rerender } = renderHook(
      ({ pathname }) => useSidebarRailState(pathname),
      { initialProps: { pathname: "/dashboard" } },
    );

    expect(result.current.collapsed).toBe(false);

    rerender({ pathname: "/jobs/job-1/team" });
    expect(result.current.collapsed).toBe(true);

    act(() => result.current.revealOnSidebarInteraction());
    expect(result.current.collapsed).toBe(false);

    rerender({ pathname: "/jobs/job-1/tasks" });
    expect(result.current.collapsed).toBe(false);

    rerender({ pathname: "/dashboard" });
    expect(result.current.collapsed).toBe(false);
  });

  it("restores a sidebar that was already collapsed before entering a job", () => {
    const { result, rerender } = renderHook(
      ({ pathname }) => useSidebarRailState(pathname),
      { initialProps: { pathname: "/dashboard" } },
    );

    act(() => result.current.setCollapsed(true));
    rerender({ pathname: "/jobs/job-1/team" });
    act(() => result.current.revealOnSidebarInteraction());
    rerender({ pathname: "/dashboard" });

    expect(result.current.collapsed).toBe(true);
  });

  it("preserves the existing Settings collapse and restore behaviour", () => {
    const { result, rerender } = renderHook(
      ({ pathname }) => useSidebarRailState(pathname),
      { initialProps: { pathname: "/dashboard" } },
    );

    rerender({ pathname: "/settings/appearance" });
    expect(result.current.collapsed).toBe(true);

    rerender({ pathname: "/dashboard" });
    expect(result.current.collapsed).toBe(false);
  });
});
