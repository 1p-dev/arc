/**
 * The bottom bar on a phone (<768px): the phone frame's last row
 * (private-repo/1p/plans/mobile-shell/, section 03), never fixed over the
 * page, so it ends where the frame ends.
 *
 * 3 slots in iOS-style: Chat / Home / Admin. Home is the Dashboard and lights
 * across its whole section (private-repo/1p/plans/ui-shell/ B65). A shared active-pill
 * slides between icons via CSS transform so tab switching feels native
 * without pulling in framer-motion.
 *
 * Rendering rules:
 *  - Only rendered by the phone's frame (PhoneShell), on a phone.
 *  - A 52px row (BOTTOM_BAR_ROW_PX): a 22px icon over an 11px label, the
 *    highlight inside the row, and the home indicator's room
 *    (`pb-safe-bottom`) the only space under it.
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

export interface BottomBarProps {
  /** Opens the navigation drawer. In Admin the last slot becomes the menu
   *  button, because Admin has no header and therefore no other way in. */
  onOpenMenu?: () => void;
  /** Slides the bar down out of view while its row closes (the keyboard, a
   *  voice session, the chat's Preview). Kept mounted so the slide animates;
   *  while hidden it is inert and aria-hidden, so neither a pointer, the Tab
   *  key nor a screen reader reaches it. */
  collapsed?: boolean;
}

export default function BottomBar({
  collapsed = false,
  onOpenMenu,
}: BottomBarProps) {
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
      // Collapsed, the bar is off screen but still mounted, so it leaves the
      // tab order and the accessibility tree too: inert and aria-hidden, not
      // only pointer-events-none (dev-skills/accessibility).
      aria-hidden={collapsed || undefined}
      {...(collapsed ? { inert: "" } : {})}
      // Laid out at the top of the frame's bar row, which closes under it
      // (PhoneFrame): it slides down out of view (translate-y-full) as the row
      // closes, with a back-out easing so it bounces back up on reveal. With
      // reduced motion it simply goes and comes back, with no slide and no
      // overshoot.
      className={`absolute inset-x-0 top-0 bg-background pb-safe-bottom shadow-[inset_0_1px_0_hsl(var(--input))] transition-transform duration-300 [transition-timing-function:cubic-bezier(0.34,1.56,0.64,1)] motion-reduce:transition-none ${
        collapsed ? "translate-y-full pointer-events-none" : ""
      }`}
    >
      <div className="relative grid grid-cols-3" style={{ height: BOTTOM_BAR_ROW_PX }}>
        {/* Active-tab pill — slides between icons via CSS transition: 44px
            inside the 52px row, 4px clear of its edges. */}
        {activeIndex >= 0 ? (
          <span
            aria-hidden
            className="pointer-events-none absolute top-1 h-11 rounded-2xl bg-accent transition-all duration-100 ease-out motion-reduce:transition-none"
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
              className={`relative z-10 flex flex-col items-center justify-center gap-[3px] transition-colors duration-100 ease-out ${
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

/**
 * The bar's row, over the home indicator's room: a 22px icon, 3px, an 11px
 * label, and 8px over and under them. The frame sizes the bar's row from it.
 */
export const BOTTOM_BAR_ROW_PX = 52;
