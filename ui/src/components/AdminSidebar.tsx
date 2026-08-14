import { useCallback, useMemo, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import LoginLogo from "@/components/setup/LoginLogo";
import NavMenu from "@/components/nav/NavMenu";
import {
  ADMIN_NAV,
  filterNavTree,
  type NavNode,
} from "@/components/nav/nav-tree";
import { useDevMode } from "@/contexts/DevModeContext";
import { DEVELOPMENT_ENABLED, useDevelopmentMode } from "@/contexts/DevelopmentModeContext";
import { useProject } from "@/contexts/ProjectContext";

const ADMIN_OPEN_MENU_KEY = "aa:openMenu:admin";

// Narrower than the main sidebar: Admin carries nav only, with no chat titles to
// fit, so it does not need the main menu's width.
export const ADMIN_SIDEBAR_WIDTH = 248;

export interface AdminSidebarProps {
  presentation?: "desktop" | "drawer";
  onNavigate?: () => void;
}

/**
 * The Admin menu. Same rows and same accordion as the main menu -- both render
 * through NavMenu -- on a dark ground supplied by `data-nav-variant="admin"`,
 * which redefines the `--sidebar-*` tokens in index.css.
 *
 * Deliberately simpler than the main sidebar: no chat list, no agent scope, and
 * no collapsed icon rail. Admin is always expanded. The route-driven collapse
 * that used to fire on /settings was removed with this menu, not re-pointed.
 */
export default function AdminSidebar({
  presentation = "desktop",
  onNavigate,
}: AdminSidebarProps = {}) {
  const drawer = presentation === "drawer";
  const location = useLocation();
  const navigate = useNavigate();
  const { devMode } = useDevMode();
  const { developmentMode } = useDevelopmentMode();
  const { enabled: projectsEnabled } = useProject();

  const tree = useMemo(
    () => filterNavTree(ADMIN_NAV, {
      projects: projectsEnabled,
      advanced: devMode,
      development: DEVELOPMENT_ENABLED && developmentMode,
    }),
    [devMode, developmentMode, projectsEnabled],
  );

  // Admin shows every group expanded: 23 pages across six groups is a short
  // enough list to scan whole, and it saves a click on every cross-group move.
  // Groups toggle independently, so closing one leaves the rest alone.
  const allGroupKeys = useMemo(
    () => tree.filter((node) => node.children?.length).map((node) => node.key),
    [tree],
  );
  const [closedGroups, setClosedGroups] = useState<ReadonlySet<string>>(() => {
    // Tolerate whatever is already in storage. This key used to hold a single
    // group name as a bare string, so JSON.parse of an existing value throws --
    // and throwing here happens during render, which takes the whole app down
    // rather than just the menu.
    try {
      const stored = localStorage.getItem(ADMIN_OPEN_MENU_KEY);
      if (!stored) return new Set<string>();
      const parsed: unknown = JSON.parse(stored);
      return new Set(
        Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string") : [],
      );
    } catch {
      return new Set<string>();
    }
  });
  const openKeys = useMemo(
    () => new Set(allGroupKeys.filter((key) => !closedGroups.has(key))),
    [allGroupKeys, closedGroups],
  );

  // The section holding the current page opens on navigation, exactly as the
  // main menu does. Admin keeps its own key so entering and leaving Admin never
  // disturbs which main-menu section was open.
  const toggleMenu = useCallback((key: string) => {
    setClosedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      if (!drawer) localStorage.setItem(ADMIN_OPEN_MENU_KEY, JSON.stringify([...next]));
      return next;
    });
  }, [drawer]);

  const handleNavigate = useCallback((
    event: React.MouseEvent<HTMLAnchorElement>,
    _node: NavNode,
    destination: string,
  ) => {
    if (
      event.button !== 0
      || event.metaKey
      || event.ctrlKey
      || event.shiftKey
      || event.altKey
    ) {
      return;
    }
    event.preventDefault();
    if (destination !== location.pathname) navigate(destination);
    onNavigate?.();
  }, [location.pathname, navigate, onNavigate]);

  // The login page's dot grid, on the same brand surface. Deliberately STATIC:
  // the login screen animates it (drift + zoom), but this menu is mounted for
  // as long as the operator is in Admin, and a perpetual animation re-commits
  // the whole page every frame. See the animation-cost section of the ui-design
  // dev-skill.
  const dotGrid = (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-0 opacity-[0.07]"
      style={{
        backgroundImage: "radial-gradient(circle at 1px 1px, #ffffff 1px, transparent 0)",
        backgroundSize: "32px 32px",
      }}
    />
  );

  const content = (
    <>
      {/* The mark is the way back to the main site. No label: a logo in the
          top-left corner is universally understood as "home", and the row it
          replaces spent a line of the menu saying so. */}
      {/* The mark's band is exactly the height of a page's sticky sub-tab strip,
          so the menu and the page's first row start on the same line. */}
      <div className="relative z-10 shrink-0 h-[var(--subtab-height)] flex items-center pl-6 pr-4">
        <Link
          to="/"
          onClick={() => onNavigate?.()}
          aria-label="Back to Easy"
          title="Back to Easy"
          className="flex items-center rounded-lg opacity-90 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
        >
          <LoginLogo className="h-5 !self-center mt-1" />
        </Link>
      </div>
      <div className="relative z-10 flex-1 min-h-0 overflow-y-auto scrollbar-none">
        <nav className="pt-5 pb-3 pl-3 space-y-1">
          <NavMenu
            tree={tree}
            pathname={location.pathname}
            openKeys={openKeys}
            onToggle={toggleMenu}
            onNavigate={handleNavigate}
          />
        </nav>
      </div>
    </>
  );

  if (drawer) {
    return (
      <aside
        data-sidebar-navigation-scope
        data-nav-variant="admin"
        data-mobile-sidebar-drawer
        className="relative flex h-full min-h-0 w-full shrink-0 flex-col overflow-hidden bg-sidebar text-sidebar-foreground overscroll-contain [&_[data-sidebar-navigation-row]]:min-h-11"
      >
        {dotGrid}
        {content}
      </aside>
    );
  }

  return (
    // Fixed, full viewport height: Admin's menu runs from the very top of the
    // window, with the header beside it rather than above it. The shell pads
    // its left by the same width (see Layout), so nothing sits underneath.
    //
    // No right border: the selected row is a pill that runs to the sidebar's
    // edge, and a 1px border paints on top of it and clips its corner. The
    // grey-to-page colour change is the edge.
    <aside
      data-sidebar-navigation-scope
      data-nav-variant="admin"
      className="hidden md:flex fixed left-0 top-0 bottom-0 z-40 flex-col bg-sidebar text-sidebar-foreground overflow-hidden"
      style={{ width: ADMIN_SIDEBAR_WIDTH }}
    >
      {dotGrid}
      {content}
    </aside>
  );
}
