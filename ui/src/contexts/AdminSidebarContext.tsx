/* eslint-disable react-refresh/only-export-components */
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

/**
 * Width and collapse state for the Admin menu.
 *
 * Deliberately separate from SidebarCollapseContext rather than shared with it:
 * the two menus are different widths on different surfaces, and an operator who
 * narrows one has said nothing about the other. Separate keys mean neither
 * disturbs the other's remembered size.
 *
 * It lives above <Layout> because Layout itself needs the width -- the shell
 * pads its left by exactly this much, so the page starts where the menu ends.
 */
interface AdminSidebarContextValue {
  width: number;
  setWidth: (width: number) => void;
  collapsed: boolean;
  setCollapsed: (collapsed: boolean) => void;
}

export const ADMIN_SIDEBAR_WIDTH_KEY = "aa:adminSidebarWidth";
export const ADMIN_SIDEBAR_COLLAPSED_KEY = "aa:adminSidebarCollapsed";

// Narrower default than the main sidebar: Admin carries nav only, with no chat
// titles to fit. The bounds match the main sidebar's so both feel the same to
// drag.
export const ADMIN_SIDEBAR_DEFAULT_WIDTH = 248;
export const ADMIN_SIDEBAR_MIN_WIDTH = 220;
export const ADMIN_SIDEBAR_MAX_WIDTH = 340;

/** Width of the collapsed icon rail. Re-exported from the shared tab module so
 *  Layout can offset the shell by it without importing the sidebar. */
export { SIDEBAR_RAIL_WIDTH as ADMIN_SIDEBAR_RAIL_WIDTH } from "@/components/nav/sidebar-tab";

function readWidth(): number {
  if (typeof window === "undefined") return ADMIN_SIDEBAR_DEFAULT_WIDTH;
  const saved = window.localStorage.getItem(ADMIN_SIDEBAR_WIDTH_KEY);
  if (!saved) return ADMIN_SIDEBAR_DEFAULT_WIDTH;
  const width = Number.parseInt(saved, 10);
  return width >= ADMIN_SIDEBAR_MIN_WIDTH && width <= ADMIN_SIDEBAR_MAX_WIDTH
    ? width
    : ADMIN_SIDEBAR_DEFAULT_WIDTH;
}

function readCollapsed(): boolean {
  if (typeof window === "undefined") return false;
  return window.localStorage.getItem(ADMIN_SIDEBAR_COLLAPSED_KEY) === "1";
}

const AdminSidebarContext = createContext<AdminSidebarContextValue>({
  width: ADMIN_SIDEBAR_DEFAULT_WIDTH,
  setWidth: () => {},
  collapsed: false,
  setCollapsed: () => {},
});

export function AdminSidebarProvider({ children }: { children: ReactNode }) {
  const [width, setWidth] = useState(readWidth);
  const [collapsed, setCollapsedState] = useState(readCollapsed);

  // Collapse persists on the click; width persists on pointer release (see
  // useSidebarResize) so a drag doesn't write on every frame.
  const setCollapsed = useCallback((next: boolean) => {
    setCollapsedState(next);
    localStorage.setItem(ADMIN_SIDEBAR_COLLAPSED_KEY, next ? "1" : "0");
  }, []);

  const value = useMemo(
    () => ({ width, setWidth, collapsed, setCollapsed }),
    [width, collapsed, setCollapsed],
  );

  return (
    <AdminSidebarContext.Provider value={value}>{children}</AdminSidebarContext.Provider>
  );
}

export function useAdminSidebar(): AdminSidebarContextValue {
  return useContext(AdminSidebarContext);
}
