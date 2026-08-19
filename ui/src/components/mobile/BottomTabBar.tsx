/**
 * Bottom-tab navigation for mobile (<768px).
 *
 * 4 slots in iOS-style: Chat / Dashboard / Automation / Admin. A shared
 * active-pill slides between icons via CSS transform so
 * tab switching feels native without pulling in framer-motion.
 *
 * Rendering rules:
 *  - Only rendered by Layout when `useIsMobile()` returns true.
 *  - Bottom padding tracks `env(safe-area-inset-bottom)` so the home
 *    indicator strip on notched iPhones never overlaps the icons.
 *  - Background uses backdrop-blur with a translucent fallback for
 *    browsers without `backdrop-filter` support.
 */
import { useCallback, useMemo } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Home, MessageSquare, MoreVertical, Settings, Zap } from "lucide-react";
import { isAdminPath } from "@/lib/admin-routes";
import { useHaptic } from "@/hooks/use-haptic";
import { useProject } from "@/contexts/ProjectContext";
import { useSession } from "@/contexts/SessionContext";

type TabKey = "chat" | "dashboard" | "automations" | "admin";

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
    matches: (p) => p === "/dashboard",
  },
  {
    key: "automations",
    label: "Automation",
    icon: Zap,
    route: "/automations",
    // Active across the whole Automations section (Active / Flows / Jobs /
    // Scheduled), mirroring the desktop sidebar's Automations group.
    matches: (p) =>
      ["/automations", "/jobs", "/manage/flows", "/cron"].some(
        (base) => p === base || p.startsWith(base + "/"),
      ),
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
  /** Opens the navigation drawer. In Admin the fourth slot becomes the menu
   *  button, because Admin has no header and therefore no other way in. */
  onOpenMenu?: () => void;
  /** Slides the bar down out of view (mobile fullscreen preview). Kept mounted
   *  so the slide animates; pointer events are disabled while hidden. */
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
  // Inside Admin the fourth slot stops being "go to Admin" -- you are already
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

  // 4 tabs → each pill occupies 25% of the bar's width.
  const pillStyle: React.CSSProperties = {
    left: `calc(${activeIndex * 25}% + 8px)`,
    width: "calc(25% - 16px)",
  };

  return (
    <nav
      aria-label="Primary navigation"
      // Slides down out of view (translate-y-full) when collapsed, with a
      // back-out easing so it bounces back up on reveal. Matches the topbar,
      // which slides up at the same time.
      className={`fixed bottom-0 left-0 right-0 z-40 border-t border-border/60 bg-background/80 backdrop-blur-xl supports-[backdrop-filter]:bg-background/70 transition-transform duration-300 [transition-timing-function:cubic-bezier(0.34,1.56,0.64,1)] ${
        collapsed ? "translate-y-full pointer-events-none" : ""
      }`}
      style={{
        paddingBottom: "env(safe-area-inset-bottom)",
      }}
    >
      <div className="relative grid h-16 grid-cols-4">
        {/* Active-tab pill — slides between icons via CSS transition. */}
        {activeIndex >= 0 ? (
          <span
            aria-hidden
            className="pointer-events-none absolute top-2 h-12 rounded-2xl bg-[hsl(var(--brand-icon)/0.12)] transition-all duration-100 ease-out"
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
              <span
                className={`text-[11px] font-medium leading-none transition-opacity duration-100 ease-out ${isActive ? "" : "opacity-80"}`}
              >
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
