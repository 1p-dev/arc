import { useCallback, useMemo, useState } from "react";
import { ChevronLeft, PanelLeft } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import NavMenu, { INACTIVE, RAIL_ROW, ROW_BASE, TOP_ROW } from "@/components/nav/NavMenu";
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
import { SIDEBAR_RAIL_WIDTH } from "@/components/nav/sidebar-tab";
import { SidebarResizeSeam } from "./SidebarResizeSeam";
import { usePromptCaptureEnabled } from "@/hooks/usePromptCaptureEnabled";
import { LOGOMARK_LIGHT } from "@/lib/brand-assets";

const ADMIN_OPEN_MENU_KEY = "aa:openMenu:admin";

/** The head's logomark: unstretched in the square icon slot, a size up from the row icons. */
const HEAD_MARK = "h-6 w-6 -m-0.5 shrink-0 object-contain select-none";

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
      {/* The way back to the main site, laid out as the first menu row: the
          mark sits in the icon column and "Back to site" in the label
          column, in the rows' own colour, so the head reads as part of the
          menu rather than a badge above it (operator, 2026-09-15). The rail
          keeps the mark only, with the label as the link's accessible name. */}
      {/* The band is the sub-tab strip's height plus the clearance under the
          row, and it holds BOTH. That clearance used to be pt-5 on the <nav>,
          which lives inside the scroll container -- so it scrolled away and the
          first menu row ended up against the head. Space that must not move
          belongs outside the thing that scrolls. */}
      <div
        className={`shrink-0 h-[calc(var(--subtab-height)+20px)] flex items-center gap-1 ${
          railed ? "justify-center px-0" : "pl-3"
        }`}
      >
        {/* The menu's one toggle at the top left, as the main sidebar's icon is (private-repo/1p/plans/panels/ ruling 31): it
            replaces the tab on the seam near the bottom, which sat over the page and moved as the menu narrowed.
            Narrowed to the rail, the band holds the toggle and "Back to site" is the rail's first row. */}
        {drawer ? null : (
          <button
            type="button"
            onClick={() => setCollapsed(!collapsed)}
            title={collapsed ? "Expand menu" : "Collapse menu"}
            aria-label={collapsed ? "Expand menu" : "Collapse menu"}
            aria-expanded={!collapsed}
            className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[var(--radius-md)] text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
          >
            <PanelLeft className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
          </button>
        )}
        {railed ? null : (
          <Link
            // `/` restores a concrete project, which would silently drop the
            // operator out of All projects on the way back from Admin.
            to={projectsEnabled && allProjects ? "/dashboard" : "/"}
            onClick={() => onNavigate?.()}
            aria-label={railed ? "Back to site" : undefined}
            title={railed ? "Back to site" : undefined}
            className={`${railed ? RAIL_ROW : `${TOP_ROW} min-w-0 flex-1`} ${ROW_BASE} ${INACTIVE} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring`}
          >
            {/* The approved 1P logomark in its light colourway, in both
                themes: the admin menu's ground is dark slate in both. Drawn a
                size up from the row icons and pulled in by the difference, so
                it centres on the icon column without widening it. */}
            <img src={LOGOMARK_LIGHT} alt="" draggable={false} className={HEAD_MARK} />
            {!railed && (
              <span className="flex flex-1 items-center gap-1">
                <ChevronLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
                Back to site
              </span>
            )}
          </Link>
        )}
      </div>
      {/* Solid sidebar colour on the scroller itself, as in SidebarRecentChats:
          text in a transparent scroller loses ClearType on Windows. */}
      <div className="flex-1 min-h-0 overflow-y-auto scrollbar-none bg-sidebar">
        <nav className={`pb-3 space-y-1 ${railed ? "px-0" : "pl-3"}`}>
          {railed ? (
            <Link
              // `/` restores a concrete project, which would silently drop the
              // operator out of All projects on the way back from Admin.
              to={projectsEnabled && allProjects ? "/dashboard" : "/"}
              onClick={() => onNavigate?.()}
              aria-label={railed ? "Back to site" : undefined}
              title={railed ? "Back to site" : undefined}
              className={`${railed ? RAIL_ROW : `${TOP_ROW} w-full`} ${ROW_BASE} ${INACTIVE} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring`}
            >
              {/* The approved 1P logomark, as in the expanded head above. */}
              <img src={LOGOMARK_LIGHT} alt="" draggable={false} className={HEAD_MARK} />
              {!railed && (
                <span className="flex flex-1 items-center gap-1">
                  <ChevronLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
                  Back to site
                </span>
              )}
            </Link>
          ) : null}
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
        {/* The resize seam, the main sidebar's own: dragged by the pointer, and a separator the arrow keys move.
            The rail is a fixed width, so there is nothing to resize while collapsed. */}
        {!collapsed && (
          <SidebarResizeSeam
            label="Resize the menu"
            width={width}
            setWidth={setWidth}
            storageKey={ADMIN_SIDEBAR_WIDTH_KEY}
            min={ADMIN_SIDEBAR_MIN_WIDTH}
            max={ADMIN_SIDEBAR_MAX_WIDTH}
          />
        )}
      </aside>
    </>
  );
}
