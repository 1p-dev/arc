import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { OPEN_MENU_KEY, sidebarMenuStateForPath } from "./nav-items";

/** The menu of pages in Compact Sidebar: which of its sections is open, and the pulse that closes the chat list's agent picker. */
export function useSidebarMenu(drawer: boolean, enabled = true) {
  const location = useLocation();
  const routeOpenMenu = sidebarMenuStateForPath(location.pathname).openMenu;
  // Accordion: only one top-level section is open at a time. The mobile
  // drawer ignores desktop persistence and starts from the active route.
  const [openMenu, setOpenMenu] = useState<string | null>(() => {
    if (!enabled) return null;
    return drawer ? routeOpenMenu : localStorage.getItem(OPEN_MENU_KEY) || null;
  });
  const wasEnabledRef = useRef(enabled);

  // Hydrate open state when Compact Sidebar turns on in a mounted sidebar.
  useEffect(() => {
    if (enabled && !wasEnabledRef.current) {
      setOpenMenu(drawer ? routeOpenMenu : routeOpenMenu ?? (localStorage.getItem(OPEN_MENU_KEY) || null));
    }
    wasEnabledRef.current = enabled;
  }, [drawer, enabled, routeOpenMenu]);

  // Bumped on nav interactions that don't necessarily change the route
  // (menu section toggles, standalone clicks on the current page) so the
  // chat list's agent picker can collapse itself on any nav click.
  const [menuPulse, setMenuPulse] = useState(0);

  const toggleMenu = useCallback((key: string) => {
    setMenuPulse((p) => p + 1);
    setOpenMenu((prev) => {
      const next = prev === key ? null : key;
      if (!drawer) {
        if (next) localStorage.setItem(OPEN_MENU_KEY, next);
        else localStorage.removeItem(OPEN_MENU_KEY);
      }
      return next;
    });
  }, [drawer]);

  const openSection = useCallback((key: string) => {
    setMenuPulse((p) => p + 1);
    setOpenMenu(key);
    if (!drawer) localStorage.setItem(OPEN_MENU_KEY, key);
  }, [drawer]);

  // The route's parent menu section follows navigation: landing anywhere
  // inside a section opens that section so the sidebar always shows where you
  // are. Disabled while the app rail is active so ribbon mode touches no menu storage.
  useEffect(() => {
    if (!enabled) return;
    if (drawer) {
      setOpenMenu(routeOpenMenu);
      return;
    }
    if (!routeOpenMenu) return;
    setOpenMenu(routeOpenMenu);
    localStorage.setItem(OPEN_MENU_KEY, routeOpenMenu);
    // location.pathname is a dep in its own right so moving between two
    // children of the same section still re-asserts that section open.
  }, [drawer, enabled, location.pathname, routeOpenMenu]);

  // Collapse the nav's menu sections only -- no pulse, so the agent picker
  // can call it without closing itself.
  const collapseNavSections = useCallback(() => {
    setOpenMenu(null);
    if (!drawer) localStorage.removeItem(OPEN_MENU_KEY);
  }, [drawer]);
  // Nav-side collapse: the sections and (via the pulse) the agent picker.
  const collapseMenus = useCallback(() => {
    setMenuPulse((p) => p + 1);
    collapseNavSections();
  }, [collapseNavSections]);

  return { openMenu, menuPulse, toggleMenu, openSection, collapseNavSections, collapseMenus };
}

export type SidebarMenu = ReturnType<typeof useSidebarMenu>;
