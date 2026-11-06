import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type Dispatch,
  type SetStateAction,
} from "react";

import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";

export type SidebarAutoCollapseScope = "job-detail" | null;

/**
 * How long a deferred click waits for the sidebar's slide-in to end before it
 * navigates anyway, so a missed transitionend never swallows the click.
 */
export const SIDEBAR_REVEAL_FALLBACK_MS = 180;

/**
 * Only a single job's own page hides the main sidebar, because that page
 * carries a sidebar of its own and the two would compete for the width.
 *
 * The job LIST does not, at any of its views. Those live under /jobs/view/ and
 * would otherwise match the same prefix as a job id, which would hide the
 * menu on a plain list page.
 */
export function sidebarAutoCollapseScope(pathname: string): SidebarAutoCollapseScope {
  if (pathname.startsWith("/jobs/view/") || pathname === "/jobs/view") return null;
  if (pathname.startsWith("/jobs/")) return "job-detail";
  return null;
}

/**
 * The route's say over the sidebar, and the reveal-before-navigate plumbing.
 *
 * `collapsed` means hidden (private-repo/1p/plans/ui-shell/, B9): there is no rail any more
 * (ruling 14), so a job's own page hides the sidebar outright while it is on
 * and the operator's choice comes back when they leave. The state itself
 * lives in SidebarCollapseContext, which owns the one `hidden` flag every
 * surface reads (the aside, the top-left icon, the peek); this hook layers
 * the page's say on top of it and never touches the persisted choice, so a
 * visit to a job page cannot rewrite what the operator chose (B8).
 */
export function useSidebarRailState(pathname: string): {
  collapsed: boolean;
  setCollapsed: Dispatch<SetStateAction<boolean>>;
  revealOnSidebarInteraction: () => void;
  shouldDeferNavigation: boolean;
  runAfterSidebarReveal: (action: () => void) => boolean;
  finishSidebarReveal: () => void;
} {
  const { hidden, overrideHidden, setHidden, setRouteHidden, setPeeking } = useSidebarCollapse();
  const scope = sidebarAutoCollapseScope(pathname);

  // A layout effect applies the page's say before the browser paints, so a
  // newly entered job page never shows an open-sidebar frame; moving between
  // one job's own pages keeps whatever the operator did there, and leaving
  // the scope lifts the say and the operator's choice shows again.
  useLayoutEffect(() => {
    if (scope === null) return;
    setRouteHidden(true);
    return () => setRouteHidden(null);
  }, [scope, setRouteHidden]);

  const pendingActionRef = useRef<(() => void) | null>(null);
  const fallbackTimerRef = useRef<number | null>(null);
  const finishSidebarReveal = useCallback(() => {
    if (fallbackTimerRef.current !== null) window.clearTimeout(fallbackTimerRef.current);
    fallbackTimerRef.current = null;
    const action = pendingActionRef.current;
    pendingActionRef.current = null;
    action?.();
  }, []);

  // A click inside the sidebar while it is hidden can only come through a
  // peek (rulings 15 to 17). It pins the sidebar first and navigates once the
  // slide-in has ended (the aside's transitionend, or the fallback), so the
  // row the operator pressed does not vanish under the pointer mid-journey.
  // While tabs hold the sidebar's room it only floats (private-repo/1p/plans/panels/): a press inside the peek never pins it, and
  // a navigation from it goes straight away and lets the peek close.
  const shouldDeferNavigation = hidden && !overrideHidden;
  const runAfterSidebarReveal = useCallback((action: () => void): boolean => {
    if (!shouldDeferNavigation) {
      if (overrideHidden) setPeeking(false);
      action();
      return false;
    }

    pendingActionRef.current = action;
    if (fallbackTimerRef.current !== null) window.clearTimeout(fallbackTimerRef.current);
    setHidden(false);
    fallbackTimerRef.current = window.setTimeout(
      finishSidebarReveal,
      SIDEBAR_REVEAL_FALLBACK_MS,
    );
    return true;
  }, [finishSidebarReveal, setHidden, shouldDeferNavigation, overrideHidden, setPeeking]);

  useEffect(() => () => {
    if (fallbackTimerRef.current !== null) window.clearTimeout(fallbackTimerRef.current);
    pendingActionRef.current = null;
  }, []);

  // Any other press inside a peeking sidebar (a menu, the filter, the agent
  // picker) pins it too, so what the operator opened does not slide away.
  const revealOnSidebarInteraction = useCallback(() => {
    if (hidden && !overrideHidden) setHidden(false);
  }, [hidden, overrideHidden, setHidden]);

  return {
    collapsed: hidden,
    setCollapsed: setHidden,
    revealOnSidebarInteraction,
    shouldDeferNavigation,
    runAfterSidebarReveal,
    finishSidebarReveal,
  };
}
