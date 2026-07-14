import { useCallback, useState, type Dispatch, type SetStateAction } from "react";

export type SidebarAutoCollapseScope = "settings" | "job-detail" | null;

interface SidebarRailState {
  collapsed: boolean;
  scope: SidebarAutoCollapseScope;
  restoreCollapsed: boolean | null;
}

export function sidebarAutoCollapseScope(pathname: string): SidebarAutoCollapseScope {
  if (pathname === "/settings" || pathname.startsWith("/settings/")) return "settings";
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

  const revealOnSidebarInteraction = useCallback(() => {
    if (scope === "job-detail") setCollapsed(false);
  }, [scope, setCollapsed]);

  return {
    collapsed: state.collapsed,
    setCollapsed,
    revealOnSidebarInteraction,
  };
}
