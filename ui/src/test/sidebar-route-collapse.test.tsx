/** @vitest-environment jsdom */

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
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

  it("leaves the sidebar alone on the routed list views", () => {
    // The list views are real routes under /jobs/, so they share the prefix a
    // job id uses. Only a job's own page has a second sidebar to make room for.
    expect(sidebarAutoCollapseScope("/jobs/view/active")).toBeNull();
    expect(sidebarAutoCollapseScope("/jobs/view/needs-input")).toBeNull();
    expect(sidebarAutoCollapseScope("/jobs/view")).toBeNull();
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

  it("finishes the sidebar reveal before running job-page navigation", () => {
    const { result } = renderHook(() => useSidebarRailState("/jobs/job-1/team"));
    const navigate = vi.fn();
    let deferred = false;

    act(() => {
      deferred = result.current.runAfterSidebarReveal(navigate);
    });

    expect(deferred).toBe(true);
    expect(result.current.collapsed).toBe(false);
    expect(navigate).not.toHaveBeenCalled();

    act(() => result.current.finishSidebarReveal());
    expect(navigate).toHaveBeenCalledOnce();
  });

  it("runs navigation immediately when no job-page reveal is needed", () => {
    const { result } = renderHook(() => useSidebarRailState("/dashboard"));
    const navigate = vi.fn();
    let deferred = true;

    act(() => {
      deferred = result.current.runAfterSidebarReveal(navigate);
    });

    expect(deferred).toBe(false);
    expect(navigate).toHaveBeenCalledOnce();
  });

  // Admin is always expanded. The route-driven collapse that used to fire on
  // /settings was removed with that menu rather than re-pointed at /admin.
  it("never collapses the sidebar on an Admin route", () => {
    const { result, rerender } = renderHook(
      ({ pathname }) => useSidebarRailState(pathname),
      { initialProps: { pathname: "/dashboard" } },
    );

    rerender({ pathname: "/admin/branding" });
    expect(result.current.collapsed).toBe(false);

    rerender({ pathname: "/admin/models/routing" });
    expect(result.current.collapsed).toBe(false);

    rerender({ pathname: "/dashboard" });
    expect(result.current.collapsed).toBe(false);
  });
});
