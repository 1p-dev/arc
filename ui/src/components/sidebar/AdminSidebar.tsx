import { useCallback, useId, useMemo, useState } from "react";
import { ArrowLeft, PanelLeft } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import NavMenu, { INACTIVE, RAIL_ROW, ROW_BASE } from "@/components/nav/NavMenu";
import {
  ADMIN_NAV,
  filterNavTree,
  openGroupForPath,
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
import { useSiteName } from "@/contexts/SiteSettingsContext";
import { SIDEBAR_RAIL_WIDTH } from "@/components/nav/sidebar-tab";
import { SidebarResizeSeam } from "./SidebarResizeSeam";
import { usePromptCaptureEnabled } from "@/hooks/usePromptCaptureEnabled";
import {
  isAdminGroupOpen,
  readAdminGroupChoices,
  writeAdminGroupChoices,
  type AdminGroupChoices,
} from "./admin-menu-groups";

/** The keyboard ring the head's links draw inside themselves, as the rows do. */
const HEAD_FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring";

export interface AdminSidebarProps {
  presentation?: "desktop" | "drawer";
  onNavigate?: () => void;
}

/**
 * The Admin menu. Rows and groups render through NavMenu, as the main menu's
 * do, in the Admin shape: quiet rows on a shaded ground supplied by
 * `data-nav-variant="admin"`, which redefines the sidebar's ground and hover
 * tokens in index.css (--admin-surface).
 *
 * Its head is the usual one for a settings area (operator, 2026-11-15: no 1p
 * mark): a "Back to <site name>" row that leaves Admin, then the menu's title,
 * "Admin", which also names the menu's navigation for a screen reader.
 *
 * Deliberately simpler than the main sidebar: no chat list and no agent scope.
 * The route-driven collapse that used to fire on /settings was removed with
 * this menu, not re-pointed.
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
  const siteName = useSiteName();
  const titleId = useId();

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

  // Installation and AI Providers start open and the rest closed, and the
  // operator's own choice for a group wins over that (admin-menu-groups.ts).
  // The phone drawer reads the choices but keeps its own presses to itself.
  const [choices, setChoices] = useState<AdminGroupChoices>(readAdminGroupChoices);
  // The group holding the current page opens each time the page changes, at
  // render time so the page and its open group paint together, and stays open
  // until the operator closes it. Nothing about it is stored.
  const currentGroup = openGroupForPath(tree, location.pathname);
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(
    () => new Set(currentGroup ? [currentGroup] : []),
  );
  const [revealedFor, setRevealedFor] = useState(location.pathname);
  if (revealedFor !== location.pathname) {
    setRevealedFor(location.pathname);
    if (currentGroup && !revealed.has(currentGroup)) setRevealed(new Set([...revealed, currentGroup]));
  }
  const openKeys = useMemo(
    () => new Set(
      tree
        .filter((node) => Boolean(node.children?.length) && isAdminGroupOpen(node.key, choices, revealed))
        .map((node) => node.key),
    ),
    [tree, choices, revealed],
  );

  const toggleMenu = useCallback((key: string) => {
    const open = !openKeys.has(key);
    const next = { ...choices, [key]: open };
    setChoices(next);
    if (!open && revealed.has(key)) {
      const rest = new Set(revealed);
      rest.delete(key);
      setRevealed(rest);
    }
    if (!drawer) writeAdminGroupChoices(next);
  }, [choices, drawer, openKeys, revealed]);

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

  // `/` restores a concrete project, which would silently drop the operator
  // out of All projects on the way back from Admin.
  const backTo = projectsEnabled && allProjects ? "/dashboard" : "/";
  const backLabel = `Back to ${siteName}`;

  const content = (
    <>
      {/* The head, as settings areas usually have it: the way back first, then
          the menu's title (operator, 2026-11-15: no 1p mark). The toggle sits
          10px down, where the main sidebar's icon sits, so it stays put when
          the operator moves between the two menus. On the rail the band holds
          the toggle alone and the way back is the rail's first row. */}
      <div
        data-admin-menu-head
        className={`flex shrink-0 items-center gap-1 ${
          drawer ? "h-12 pl-4 pr-14" : railed ? "justify-center pb-1 pt-2.5" : "pb-1 pl-3 pr-3 pt-2.5"
        }`}
      >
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
            to={backTo}
            onClick={() => onNavigate?.()}
            className={`flex h-[30px] min-w-0 items-center gap-1.5 rounded-[8px] px-1.5 text-sm ${INACTIVE} ${HEAD_FOCUS} ${drawer ? "min-h-11" : ""}`}
          >
            <ArrowLeft className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            <span className="truncate">{backLabel}</span>
          </Link>
        )}
      </div>
      {/* The title lines up with the rows' icons: the nav's 12px and a row's 10px. */}
      {railed ? null : (
        <p
          id={titleId}
          className="shrink-0 px-[22px] pb-2 pt-3 text-[15px] font-semibold tracking-[-0.01em] text-sidebar-foreground"
        >
          Admin
        </p>
      )}
      {/* Solid sidebar colour on the scroller itself, as in SidebarRecentChats:
          text in a transparent scroller loses ClearType on Windows. */}
      <div className="flex-1 min-h-0 overflow-y-auto scrollbar-none bg-sidebar">
        <nav
          aria-labelledby={railed ? undefined : titleId}
          aria-label={railed ? "Admin" : undefined}
          className={`pb-3 space-y-1 ${railed ? "px-0" : "px-3"}`}
        >
          {railed ? (
            <Link
              to={backTo}
              onClick={() => onNavigate?.()}
              aria-label={backLabel}
              title={backLabel}
              className={`${RAIL_ROW} ${ROW_BASE} ${INACTIVE} ${HEAD_FOCUS}`}
            >
              <ArrowLeft className="h-5 w-5 shrink-0" strokeWidth={2} aria-hidden="true" />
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

          No right border: the change of shade from the menu to the page is
          the edge. */}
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
