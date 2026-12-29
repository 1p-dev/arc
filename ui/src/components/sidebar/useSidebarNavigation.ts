import { useCallback, useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { NavNode } from "@/components/nav/nav-tree";
import { useSession } from "@/contexts/SessionContext";
import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { useSidebarRailState } from "@/hooks/useSidebarRailState";
import { NEW_CHAT_PROJECT_ROUTE } from "@/lib/project-routes";
import { afterNextPaint, beginSidebarChatNavigation, beginSidebarPageNavigation, finishSidebarNavigation } from "@/lib/sidebar-navigation";

export interface SidebarNavigationOptions {
  drawer: boolean;
  onNavigate?: () => void;
  scopedAgentId: string | null;
  visibleNavItems?: readonly NavNode[];
  collapseMenus?: () => void;
}

/**
 * Where a press in the sidebar goes: the pressed row lights up before the page changes, and a press inside a peek pins
 * the sidebar first and navigates after. It also says whether the column is hidden, which that order depends on.
 */
export function useSidebarNavigation({ drawer, onNavigate, scopedAgentId, visibleNavItems, collapseMenus }: SidebarNavigationOptions) {
  const location = useLocation();
  const navigate = useNavigate();
  const { resetChat } = useSession();
  const { overrideHidden } = useSidebarCollapse();
  const {
    collapsed: desktopHidden,
    revealOnSidebarInteraction,
    shouldDeferNavigation,
    runAfterSidebarReveal,
    finishSidebarReveal,
  } = useSidebarRailState(location.pathname);
  // The phone drawer is the pinned desktop column: the sheet is open or
  // closed instead, so it never reads the hidden state and never writes it.
  // While tabs (a wide preview) hold the sidebar's room it is hidden whatever the operator chose, and only ever
  // floats over the page on a peek.
  const hidden = drawer ? false : desktopHidden || overrideHidden;
  const cancelScheduledNavigationRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    cancelScheduledNavigationRef.current?.();
    cancelScheduledNavigationRef.current = null;
    finishSidebarNavigation();
  }, []);

  const navigateAfterSidebarReveal = useCallback((to: string) => {
    if (drawer) {
      navigate(to);
      onNavigate?.();
      return;
    }
    runAfterSidebarReveal(() => navigate(to));
  }, [drawer, navigate, onNavigate, runAfterSidebarReveal]);

  const handleSidebarNavigate = useCallback(() => {
    collapseMenus?.();
    onNavigate?.();
  }, [collapseMenus, onNavigate]);

  const handleSidebarRouteClick = useCallback((
    event: React.MouseEvent<HTMLAnchorElement>,
    destination: string,
    surface: "chat" | "page",
    beforeNavigation?: () => void,
  ) => {
    if (
      event.button !== 0
      || event.metaKey
      || event.ctrlKey
      || event.shiftKey
      || event.altKey
      || event.currentTarget.hasAttribute("download")
      || (event.currentTarget.getAttribute("target") ?? "_self") !== "_self"
    ) {
      return;
    }

    event.preventDefault();
    if (cancelScheduledNavigationRef.current) {
      cancelScheduledNavigationRef.current();
      cancelScheduledNavigationRef.current = null;
      finishSidebarNavigation();
    }

    if (destination === location.pathname) {
      beforeNavigation?.();
      onNavigate?.();
      return;
    }

    const feedbackStarted = surface === "chat"
      ? beginSidebarChatNavigation(event.currentTarget)
      : beginSidebarPageNavigation(event.currentTarget);
    const finishNavigation = () => {
      cancelScheduledNavigationRef.current = null;
      beforeNavigation?.();
      navigate(destination);
      onNavigate?.();
    };
    cancelScheduledNavigationRef.current = feedbackStarted
      ? afterNextPaint(finishNavigation)
      : null;
    if (!feedbackStarted) finishNavigation();
  }, [location.pathname, navigate, onNavigate]);

  const handleDesktopSidebarClickCapture = useCallback((event: React.MouseEvent<HTMLElement>) => {
    if (!shouldDeferNavigation) {
      revealOnSidebarInteraction();
      return;
    }

    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target : null;
    const anchor = target?.closest("a[href]");
    if (!anchor || !event.currentTarget.contains(anchor)) {
      revealOnSidebarInteraction();
      return;
    }
    if (anchor.hasAttribute("download") || (anchor.getAttribute("target") ?? "_self") !== "_self") return;

    const href = anchor.getAttribute("href");
    if (!href?.startsWith("/")) return;
    event.preventDefault();
    event.stopPropagation();

    let destination = href;
    let beforeNavigation: (() => void) | undefined;
    if (href === "/") {
      destination = scopedAgentId ? `/chat/${scopedAgentId}` : "/";
      beforeNavigation = () => {
        resetChat(scopedAgentId ?? undefined);
        collapseMenus?.();
      };
    } else if (href === NEW_CHAT_PROJECT_ROUTE) {
      beforeNavigation = collapseMenus;
    } else if (visibleNavItems) {
      const item = visibleNavItems.find((candidate) => candidate.to === href);
      if (item && !item.children) beforeNavigation = collapseMenus;
    }

    if (cancelScheduledNavigationRef.current) {
      cancelScheduledNavigationRef.current();
      cancelScheduledNavigationRef.current = null;
      finishSidebarNavigation();
    }
    if (destination !== location.pathname) {
      if (href === "/") beginSidebarChatNavigation(anchor as HTMLElement);
      else beginSidebarPageNavigation(anchor as HTMLElement);
    }
    runAfterSidebarReveal(() => {
      beforeNavigation?.();
      navigate(destination);
    });
  }, [
    collapseMenus,
    location.pathname,
    navigate,
    resetChat,
    revealOnSidebarInteraction,
    runAfterSidebarReveal,
    scopedAgentId,
    shouldDeferNavigation,
    visibleNavItems,
  ]);

  // A click inside a peeking sidebar pins it first (runAfterSidebarReveal)
  // and its navigation waits for the reveal to land. Pinning moves the aside
  // from its peek into the flow with no transition to wait for, so the commit
  // that pins is the reveal: what was waiting runs once it has painted.
  useEffect(() => {
    if (!hidden) finishSidebarReveal();
  }, [hidden, finishSidebarReveal]);

  return { hidden, navigateAfterSidebarReveal, handleSidebarRouteClick, handleSidebarNavigate, handleDesktopSidebarClickCapture };
}

export type SidebarNavigation = ReturnType<typeof useSidebarNavigation>;
