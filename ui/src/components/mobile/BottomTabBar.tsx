/**
 * Bottom-tab navigation for mobile (<768px).
 *
 * 3 slots in iOS-style: Chat / Home / Admin. Home is the Dashboard and lights
 * across its whole section (private-repo/1p/plans/ui-shell/ B65). A shared active-pill
 * slides between icons via CSS transform so tab switching feels native
 * without pulling in framer-motion.
 *
 * Rendering rules:
 *  - Only rendered by Layout when `useIsMobile()` returns true.
 *  - Bottom padding tracks `env(safe-area-inset-bottom)` so the home
 *    indicator strip on notched iPhones never overlaps the icons.
 *  - Opaque page background with a hairline on top, no blur and no
 *    translucency, and the active pill an opaque hover tone: its labels sit
 *    on opaque paint, so ClearType holds (private-repo/1p/plans/ui-shell/ ruling 4).
 *    Inactive labels dim through the muted text token, never opacity.
 */
import { useCallback, useMemo } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Home, MessageSquare, MoreVertical, Settings } from "lucide-react";
import { isAdminPath } from "@/lib/admin-routes";
import { MAIN_NAV, openGroupForPath } from "@/components/nav/nav-tree";
import { useHaptic } from "@/hooks/use-haptic";
import { useProject } from "@/contexts/ProjectContext";
import { useSession } from "@/contexts/SessionContext";

type TabKey = "chat" | "dashboard" | "admin";

interface TabDef {
  key: TabKey;
  label: string;
  icon: typeof Home;
  /** Route to navigate to. */
  route: string;
  /** Predicate matching the current pathname; first match wins. */
  matches?: (pathname: string) => boolean;
}

const TABS: TabDef[] = [
  {
    key: "chat",
    label: "Chat",
    icon: MessageSquare,
    route: "/",
    matches: (p) => p === "/" || p.startsWith("/chat/"),
  },
  {
    key: "dashboard",
    label: "Home",
    icon: Home,
    route: "/dashboard",
    // Lit across the whole Dashboard section (Flows, Jobs, Scheduled, Active
    // Agents), read from the sidebar's own tree so the two never drift.
    matches: (p) => openGroupForPath(MAIN_NAV, p) === "dashboard",
  },
  {
    key: "admin",
    label: "Admin",
    icon: Settings,
    route: "/admin",
    matches: isAdminPath,
  },
];

export interface BottomTabBarProps {
  /** Opens the navigation drawer. In Admin the last slot becomes the menu
   *  button, because Admin has no header and therefore no other way in. */
  onOpenMenu?: () => void;
  /** Slides the bar down out of view (mobile fullscreen preview). Kept mounted
   *  so the slide animates; while hidden it is inert and aria-hidden, so
   *  neither a pointer, the Tab key nor a screen reader reaches it. */
  collapsed?: boolean;
}

export default function BottomTabBar({
  collapsed = false,
  onOpenMenu,
}: BottomTabBarProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const haptic = useHaptic();
  const { resetChat } = useSession();
  const { enabled: projectsEnabled, allProjects } = useProject();

  const inAdmin = isAdminPath(location.pathname);
  // Inside Admin the last slot stops being "go to Admin" -- you are already
  // there -- and becomes the drawer opener, which is otherwise unreachable now
  // that Admin has no header.
  const tabs = useMemo<TabDef[]>(
    () => TABS.map((tab) => (tab.key === "admin" && inAdmin
      ? { ...tab, label: "Menu", icon: MoreVertical }
      : tab)),
    [inAdmin],
  );

  const activeIndex = useMemo(() => {
    return tabs.findIndex((tab) => tab.matches?.(location.pathname));
  }, [location.pathname, tabs]);

  const onTap = useCallback(
    (tab: TabDef) => {
      haptic("light");
      if (tab.key === "admin" && inAdmin) {
        onOpenMenu?.();
        return;
      }
      if (tab.route === "/") {
        // A blank chat route restores a concrete project, so in All projects
        // this tab would quietly drop the operator out of the mode. The desktop
        // hides New chat there and sends project-bound routes to the dashboard;
        // this is the same rule for the one mobile entry point.
        if (projectsEnabled && allProjects) {
          navigate("/dashboard");
          return;
        }
        // "Chat" tab resets the active session so tapping it from inside a
        // thread sends the user back to the home/new-chat state.
        resetChat();
      }
      navigate(tab.route);
    },
    [allProjects, haptic, inAdmin, navigate, onOpenMenu, projectsEnabled, resetChat],
  );

  // Each pill occupies one tab's share of the bar's width.
  const tabShare = 100 / tabs.length;
  const pillStyle: React.CSSProperties = {
    left: `calc(${activeIndex * tabShare}% + 8px)`,
    width: `calc(${tabShare}% - 16px)`,
  };

  return (
    <nav
      aria-label="Primary navigation"
      data-bottom-tab-bar
      // Collapsed, the bar is off screen but still mounted, so it leaves the
      // tab order and the accessibility tree too: inert and aria-hidden, not
      // only pointer-events-none (dev-skills/accessibility).
      aria-hidden={collapsed || undefined}
      {...(collapsed ? { inert: "" } : {})}
      // Slides down out of view (translate-y-full) when collapsed, with a
      // back-out easing so it bounces back up on reveal. With reduced motion
      // it simply goes and comes back, with no slide and no overshoot.
      className={`fixed bottom-0 left-0 right-0 z-40 border-t border-input bg-background transition-transform duration-300 [transition-timing-function:cubic-bezier(0.34,1.56,0.64,1)] motion-reduce:transition-none ${
        collapsed ? "translate-y-full pointer-events-none" : ""
      }`}
      style={{
        paddingBottom: "env(safe-area-inset-bottom)",
      }}
    >
      <div className="relative grid h-16 grid-cols-3">
        {/* Active-tab pill — slides between icons via CSS transition. */}
        {activeIndex >= 0 ? (
          <span
            aria-hidden
            className="pointer-events-none absolute top-2 h-12 rounded-2xl bg-accent transition-all duration-100 ease-out motion-reduce:transition-none"
            style={pillStyle}
          />
        ) : null}
        {tabs.map((tab, i) => {
          const isActive = i === activeIndex;
          const Icon = tab.icon;
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => onTap(tab)}
              aria-current={isActive ? "page" : undefined}
              aria-label={tab.label}
              className={`relative z-10 flex flex-col items-center justify-center gap-0.5 transition-colors duration-100 ease-out ${
                isActive
                  ? "text-[hsl(var(--brand-icon))]"
                  : "text-muted-foreground active:text-foreground"
              }`}
            >
              <Icon
                className="h-[22px] w-[22px] transition-[color,stroke-width] duration-100 ease-out"
                strokeWidth={isActive ? 2.25 : 2}
              />
              <span className="text-[11px] font-medium leading-none">
                {tab.label}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}

/** Height the bottom tab occupies, used by Layout for content-padding math. */
export const BOTTOM_TAB_BAR_HEIGHT_PX = 64;
