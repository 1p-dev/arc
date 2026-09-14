import { useCallback, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import LoginLogo from "@/components/setup/LoginLogo";
import NavMenu from "@/components/nav/NavMenu";
import {
  ADMIN_NAV,
  filterNavTree,
  type NavNode,
} from "@/components/nav/nav-tree";
import {
  ADMIN_SIDEBAR_MAX_WIDTH,
  ADMIN_SIDEBAR_MIN_WIDTH,
  ADMIN_SIDEBAR_WIDTH_KEY,
  useAdminSidebar,
} from "@/contexts/AdminSidebarContext";
import { useDevMode } from "@/contexts/DevModeContext";
import { DEVELOPMENT_ENABLED, useDevelopmentMode } from "@/contexts/DevelopmentModeContext";
import { useProject } from "@/contexts/ProjectContext";
import { SIDEBAR_RAIL_WIDTH, SIDEBAR_TAB_CLASSES } from "@/components/nav/sidebar-tab";
import { useSidebarResize } from "@/hooks/useSidebarResize";
import { EASY_MARK_DATA_URI } from "@/lib/easy-mark";
import { usePromptCaptureEnabled } from "@/hooks/usePromptCaptureEnabled";

const ADMIN_OPEN_MENU_KEY = "aa:openMenu:admin";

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
  const { width, setWidth, collapsed, setCollapsed } = useAdminSidebar();
  const onDragStart = useSidebarResize({
    width,
    setWidth,
    storageKey: ADMIN_SIDEBAR_WIDTH_KEY,
    min: ADMIN_SIDEBAR_MIN_WIDTH,
    max: ADMIN_SIDEBAR_MAX_WIDTH,
  });
  const { devMode } = useDevMode();
  const { developmentMode } = useDevelopmentMode();
  const { enabled: promptCaptureEnabled } = usePromptCaptureEnabled();
  const { enabled: projectsEnabled, allProjects } = useProject();

  const tree = useMemo(
    () => filterNavTree(ADMIN_NAV, {
      projects: projectsEnabled,
      concreteProject: true,
      advanced: devMode,
      development: DEVELOPMENT_ENABLED && developmentMode,
      promptCapture: promptCaptureEnabled,
    }),
    [devMode, developmentMode, projectsEnabled, promptCaptureEnabled],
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

  // The drawer is always the full menu: a phone has no seam to drag and no tab
  // to click, so a rail there would be a dead end.
  const railed = collapsed && !drawer;

  const content = (
    <>
      {/* The mark is the way back to the main site. No label: a logo in the
          top-left corner is universally understood as "home", and the row it
          replaces spent a line of the menu saying so. */}
      {/* The band is the sub-tab strip's height plus the clearance under the
          mark, and it holds BOTH. That clearance used to be pt-5 on the <nav>,
          which lives inside the scroll container -- so it scrolled away and the
          first menu row ended up against the mark. Space that must not move
          belongs outside the thing that scrolls. */}
      <div
        className={`shrink-0 h-[calc(var(--subtab-height)+20px)] flex items-center ${
          railed ? "justify-center px-0" : "pl-6 pr-4"
        }`}
      >
        <Link
          // `/` restores a concrete project, which would silently drop the
          // operator out of All projects on the way back from Admin.
          to={projectsEnabled && allProjects ? "/dashboard" : "/"}
          onClick={() => onNavigate?.()}
          aria-label="Back to Easy"
          title="Back to Easy"
          className="flex items-center rounded-lg opacity-90 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
        >
          {/* The rail has no room for the wordmark, so it wears the mark --
              the bracket and the three brand bars, same asset the launcher
              and the assist greeter use. */}
          {railed
            ? (
              <img
                src={EASY_MARK_DATA_URI}
                alt="easy"
                draggable={false}
                className="h-7 w-7 select-none"
              />
            )
            : <LoginLogo className="h-5 !self-center mt-1" />}
        </Link>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto scrollbar-none">
        <nav className={`pb-3 space-y-1 ${railed ? "px-0" : "pl-3"}`}>
          <NavMenu
            tree={tree}
            pathname={location.pathname}
            openKeys={openKeys}
            onToggle={toggleMenu}
            collapsed={railed}
            onCollapsedGroupClick={() => setCollapsed(false)}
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
        {content}
      </aside>
    );
  }

  return (
    <>
      {/* Fixed, full viewport height: Admin's menu runs from the very top of
          the window, with the header beside it rather than above it. The shell
          pads its left by the same width (see Layout), so nothing sits
          underneath.

          No right border: the selected row is a pill that runs to the
          sidebar's edge, and a 1px border paints on top of it and clips its
          corner. The grey-to-page colour change is the edge. */}
      <aside
        data-sidebar-navigation-scope
        data-nav-variant="admin"
        className="hidden md:flex fixed left-0 top-0 bottom-0 z-40 flex-col bg-sidebar text-sidebar-foreground overflow-hidden"
        style={{ width: collapsed ? SIDEBAR_RAIL_WIDTH : width }}
      >
        {content}
        {/* The resize seam, same 1px strip as the main sidebar's. The rail is a
            fixed width, so there is nothing to drag while collapsed. */}
        {!collapsed && (
          <div
            onMouseDown={onDragStart}
            className="absolute right-0 top-0 bottom-0 z-40 w-1 cursor-col-resize transition-colors hover:bg-primary/20"
          />
        )}
      </aside>

      {/* Edge toggle tab, the same control the main sidebar uses. The `left` x
          is the seam: expanded, the tab centres on it; collapsed, it nudges
          right so about three quarters sits past the rail. */}
      <button
        onClick={() => setCollapsed(!collapsed)}
        style={{ left: collapsed ? SIDEBAR_RAIL_WIDTH : width }}
        className={`${SIDEBAR_TAB_CLASSES} bottom-20 ${
          collapsed ? "-translate-x-1/4" : "-translate-x-1/2"
        }`}
        title={collapsed ? "Expand menu" : "Collapse menu"}
        aria-label={collapsed ? "Expand menu" : "Collapse menu"}
      >
        {collapsed
          ? <ChevronRight className="h-4 w-4" strokeWidth={2.5} />
          : <ChevronLeft className="h-4 w-4" strokeWidth={2.5} />}
      </button>
    </>
  );
}
