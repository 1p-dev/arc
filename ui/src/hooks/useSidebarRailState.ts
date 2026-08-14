import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";

export type SidebarAutoCollapseScope = "job-detail" | null;

const SIDEBAR_REVEAL_FALLBACK_MS = 180;

interface SidebarRailState {
  collapsed: boolean;
  scope: SidebarAutoCollapseScope;
  restoreCollapsed: boolean | null;
}

/**
 * Only a single job's own page collapses the main sidebar, because that page
 * carries a sidebar of its own and the two would compete for the width.
 *
 * The job LIST does not, at any of its views. Those live under /jobs/view/ and
 * would otherwise match the same prefix as a job id, which would collapse the
 * menu on a plain list page.
 */
export function sidebarAutoCollapseScope(pathname: string): SidebarAutoCollapseScope {
  if (pathname.startsWith("/jobs/view/") || pathname === "/jobs/view") return null;
  if (pathname.startsWith("/jobs/")) return "job-detail";
  return null;
}

function applyScope(
  state: SidebarRailState,
  nextScope: SidebarAutoCollapseScope,
): SidebarRailState {
  if (state.scope === nextScope) return state;

  if (nextScope) {
    return {
      collapsed: true,
      scope: nextScope,
      restoreCollapsed: state.scope ? state.restoreCollapsed : state.collapsed,
    };
  }

  return {
    collapsed: state.restoreCollapsed ?? state.collapsed,
    scope: null,
    restoreCollapsed: null,
  };
}

export function useSidebarRailState(pathname: string): {
  collapsed: boolean;
  setCollapsed: Dispatch<SetStateAction<boolean>>;
  revealOnSidebarInteraction: () => void;
  shouldDeferNavigation: boolean;
  runAfterSidebarReveal: (action: () => void) => boolean;
  finishSidebarReveal: () => void;
} {
  const scope = sidebarAutoCollapseScope(pathname);
  const [state, setState] = useState<SidebarRailState>(() => ({
    collapsed: scope !== null,
    scope,
    restoreCollapsed: scope ? false : null,
  }));

  // Route-derived state is updated during render so a newly-entered job page
  // never commits one expanded-sidebar frame before collapsing.
  if (state.scope !== scope) {
    setState(applyScope(state, scope));
  }

  const setCollapsed = useCallback<Dispatch<SetStateAction<boolean>>>((value) => {
    setState((current) => {
      const collapsed = typeof value === "function" ? value(current.collapsed) : value;
      return collapsed === current.collapsed ? current : { ...current, collapsed };
    });
  }, []);

  const pendingActionRef = useRef<(() => void) | null>(null);
  const fallbackTimerRef = useRef<number | null>(null);
  const finishSidebarReveal = useCallback(() => {
    if (fallbackTimerRef.current !== null) window.clearTimeout(fallbackTimerRef.current);
    fallbackTimerRef.current = null;
    const action = pendingActionRef.current;
    pendingActionRef.current = null;
    action?.();
  }, []);

  const shouldDeferNavigation = scope === "job-detail" && state.collapsed;
  const runAfterSidebarReveal = useCallback((action: () => void): boolean => {
    if (!shouldDeferNavigation) {
      action();
      return false;
    }

    pendingActionRef.current = action;
    if (fallbackTimerRef.current !== null) window.clearTimeout(fallbackTimerRef.current);
    setCollapsed(false);
    fallbackTimerRef.current = window.setTimeout(
      finishSidebarReveal,
      SIDEBAR_REVEAL_FALLBACK_MS,
    );
    return true;
  }, [finishSidebarReveal, setCollapsed, shouldDeferNavigation]);

  useEffect(() => () => {
    if (fallbackTimerRef.current !== null) window.clearTimeout(fallbackTimerRef.current);
    pendingActionRef.current = null;
  }, []);

  const revealOnSidebarInteraction = useCallback(() => {
    if (scope === "job-detail") setCollapsed(false);
  }, [scope, setCollapsed]);

  return {
    collapsed: state.collapsed,
    setCollapsed,
    revealOnSidebarInteraction,
    shouldDeferNavigation,
    runAfterSidebarReveal,
    finishSidebarReveal,
  };
}
