/** @vitest-environment jsdom */

import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  SIDEBAR_HIDDEN_STORAGE_KEY,
  SidebarCollapseProvider,
} from "@/contexts/SidebarCollapseContext";
import {
  SIDEBAR_REVEAL_FALLBACK_MS,
  sidebarAutoCollapseScope,
  useSidebarRailState,
} from "@/hooks/useSidebarRailState";

// `collapsed` is the context's one `hidden` flag (private-repo/1p/plans/ui-shell/, B8 and
// B9), so the hook reads and writes it through the provider.
const wrapper = ({ children }: { children: ReactNode }) => (
  <SidebarCollapseProvider>{children}</SidebarCollapseProvider>
);

describe("sidebar route collapse", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.useRealTimers());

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

  it("hides on a job detail, pins on interaction, and restores on exit", () => {
    const { result, rerender } = renderHook(
      ({ pathname }) => useSidebarRailState(pathname),
      { initialProps: { pathname: "/dashboard" }, wrapper },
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

  it("restores a sidebar that was already hidden before entering a job", () => {
    const { result, rerender } = renderHook(
      ({ pathname }) => useSidebarRailState(pathname),
      { initialProps: { pathname: "/dashboard" }, wrapper },
    );

    act(() => result.current.setCollapsed(true));
    rerender({ pathname: "/jobs/job-1/team" });
    act(() => result.current.revealOnSidebarInteraction());
    rerender({ pathname: "/dashboard" });

    expect(result.current.collapsed).toBe(true);
  });

  it("never writes a job page's hide into the operator's choice", () => {
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "0");
    const { result, rerender } = renderHook(
      ({ pathname }) => useSidebarRailState(pathname),
      { initialProps: { pathname: "/dashboard" }, wrapper },
    );

    rerender({ pathname: "/jobs/job-1/team" });
    expect(result.current.collapsed).toBe(true);
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("0");

    // Hiding or pinning while the job page is on is the page's layer too.
    act(() => result.current.setCollapsed(false));
    act(() => result.current.setCollapsed(true));
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("0");

    rerender({ pathname: "/dashboard" });
    expect(result.current.collapsed).toBe(false);
  });

  it.each([
    ["0", false],
    ["1", true],
  ])("restores the persisted choice %s after a reload inside the job", (stored, expected) => {
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, stored);
    const { result, rerender } = renderHook(
      ({ pathname }) => useSidebarRailState(pathname),
      { initialProps: { pathname: "/jobs/job-1/team" }, wrapper },
    );

    expect(result.current.collapsed).toBe(true);
    rerender({ pathname: "/dashboard" });
    expect(result.current.collapsed).toBe(expected);
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe(stored);
  });

  it("pins the job page's hidden sidebar before running its navigation", () => {
    const { result } = renderHook(() => useSidebarRailState("/jobs/job-1/team"), { wrapper });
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

  it("pins a hidden sidebar on any route before navigating from a click inside it", () => {
    // A click inside a hidden sidebar can only come through a peek (rulings
    // 15 to 17): the sidebar pins first, the row follows once it has landed.
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
    const { result } = renderHook(() => useSidebarRailState("/dashboard"), { wrapper });
    const navigate = vi.fn();

    expect(result.current.collapsed).toBe(true);
    expect(result.current.shouldDeferNavigation).toBe(true);

    let deferred = false;
    act(() => {
      deferred = result.current.runAfterSidebarReveal(navigate);
    });
    expect(deferred).toBe(true);
    expect(result.current.collapsed).toBe(false);
    expect(result.current.shouldDeferNavigation).toBe(false);
    expect(navigate).not.toHaveBeenCalled();

    act(() => result.current.finishSidebarReveal());
    expect(navigate).toHaveBeenCalledOnce();
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("0");
  });

  it("navigates after the fallback when no slide-in transition ends", () => {
    vi.useFakeTimers();
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
    const { result } = renderHook(() => useSidebarRailState("/dashboard"), { wrapper });
    const navigate = vi.fn();

    act(() => {
      result.current.runAfterSidebarReveal(navigate);
    });
    act(() => {
      vi.advanceTimersByTime(SIDEBAR_REVEAL_FALLBACK_MS - 1);
    });
    expect(navigate).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(navigate).toHaveBeenCalledOnce();

    // A transitionend arriving after the fallback has nothing left to run.
    act(() => result.current.finishSidebarReveal());
    expect(navigate).toHaveBeenCalledOnce();
  });

  it("pins a hidden sidebar on any other interaction inside it", () => {
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
    const { result } = renderHook(() => useSidebarRailState("/dashboard"), { wrapper });

    act(() => result.current.revealOnSidebarInteraction());
    expect(result.current.collapsed).toBe(false);
  });

  it("runs navigation immediately when the sidebar is already pinned", () => {
    const { result } = renderHook(() => useSidebarRailState("/dashboard"), { wrapper });
    const navigate = vi.fn();
    let deferred = true;

    act(() => {
      deferred = result.current.runAfterSidebarReveal(navigate);
    });

    expect(deferred).toBe(false);
    expect(navigate).toHaveBeenCalledOnce();
  });

  // Admin is always shown. The route-driven collapse that used to fire on
  // /settings was removed with that menu rather than re-pointed at /admin.
  it("never hides the sidebar on an Admin route", () => {
    const { result, rerender } = renderHook(
      ({ pathname }) => useSidebarRailState(pathname),
      { initialProps: { pathname: "/dashboard" }, wrapper },
    );

    rerender({ pathname: "/admin/branding" });
    expect(result.current.collapsed).toBe(false);

    rerender({ pathname: "/admin/models/routing" });
    expect(result.current.collapsed).toBe(false);

    rerender({ pathname: "/dashboard" });
    expect(result.current.collapsed).toBe(false);
  });
});
