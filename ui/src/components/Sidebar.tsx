import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { Activity, BarChart3, Bot, Bug, CheckSquare, ChevronLeft, HardDrive, LogOut, Menu, MessageSquare, Search, Settings, Sparkles, X, Phone } from "lucide-react";
import { useDevMode } from "@/contexts/DevModeContext";
import { useSession } from "@/contexts/SessionContext";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { useAgentList } from "@/monitors/hooks";
import type { TaggedSessionRow } from "@/monitors/hooks";
import { GatewayContext } from "@/gateway/store";
import { sessionTitle } from "@/components/SessionRow";

type NavItem = { to: string; label: string; icon: typeof MessageSquare; devOnly?: boolean };

// ---------------------------------------------------------------------------
// Day label -- same logic as Activity page
// ---------------------------------------------------------------------------

function dateLabel(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const msgDay = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const diffDays = Math.floor((today.getTime() - msgDay.getTime()) / 86_400_000);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

type DayGroup = { label: string; sessions: TaggedSessionRow[] };

function groupByDay(sessions: TaggedSessionRow[]): DayGroup[] {
  const groups: DayGroup[] = [];
  let current: DayGroup | null = null;
  for (const s of sessions) {
    const label = s.updatedAt ? dateLabel(s.updatedAt) : "Older";
    if (!current || current.label !== label) {
      current = { label, sessions: [] };
      groups.push(current);
    }
    current.sessions.push(s);
  }
  return groups;
}

// ---------------------------------------------------------------------------
// Lightweight sidebar sessions fetch (max 15 per agent)
// ---------------------------------------------------------------------------

const SIDEBAR_SESSIONS_LIMIT = 15;

function useSidebarSessions(agents: { id: string }[]) {
  const gw = useContext(GatewayContext);
  const [sessions, setSessions] = useState<TaggedSessionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const fetchRef = useRef(0);

  const agentIds = useMemo(() => agents.map((a) => a.id), [agents]);

  const doFetch = useCallback(() => {
    if (agentIds.length === 0) { setSessions([]); setLoading(false); return; }
    const id = ++fetchRef.current;
    setLoading(true);
    Promise.all(
      agentIds.map((aid) =>
        gw.request("sessions.list", { agentId: aid, includeDerivedTitles: true, limit: SIDEBAR_SESSIONS_LIMIT })
          .then((res) => {
            if (!res.ok || !res.payload) return [] as TaggedSessionRow[];
            return ((res.payload as any).sessions ?? []).map((s: any) => ({ ...s, agentId: aid }));
          })
          .catch(() => [] as TaggedSessionRow[]),
      ),
    ).then((all) => {
      if (fetchRef.current !== id) return;
      const merged = all.flat().sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      const seen = new Set<string>();
      const unique = merged.filter((s) => { if (seen.has(s.key)) return false; seen.add(s.key); return true; });
      setSessions(unique);
      setLoading(false);
    });
  }, [gw, agentIds]);

  useEffect(() => { doFetch(); }, [doFetch]);

  return { sessions, loading };
}

// ---------------------------------------------------------------------------
// Sidebar recent chats -- native scroll with sticky day headers
// ---------------------------------------------------------------------------

function SidebarRecentChats() {
  const agents = useAgentList();
  const navigate = useNavigate();
  const { continueSession } = useSession();

  const { sessions, loading } = useSidebarSessions(agents);
  const groups = useMemo(() => groupByDay(sessions), [sessions]);

  const openSession = (key: string) => {
    void continueSession(key);
    navigate(`/chat/${key.split(":").join("/")}`, { replace: true });
  };

  if (loading && sessions.length === 0) {
    return <div className="flex-1 min-h-0" />;
  }

  if (groups.length === 0) return <div className="flex-1 min-h-0" />;

  return (
    <div className="flex-1 min-h-0 overflow-y-auto">
      {groups.map((group) => (
        <div key={group.label}>
          {/* Sticky day header */}
          <div className="sticky top-0 z-10 flex items-center gap-2 px-4 pt-3 pb-1 bg-sidebar">
            <span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">
              {group.label}
            </span>
            <div className="h-px flex-1 bg-sidebar-border" />
            <button
              onClick={() => navigate("/search?scope=sessions")}
              className="text-muted-foreground hover:text-foreground transition-colors shrink-0"
              title="Search chats"
            >
              <Search className="w-3 h-3" />
            </button>
          </div>
          {/* Session items */}
          {group.sessions.map((s) => {
            const raw = sessionTitle(s);
            const title = raw === "..." || raw === "\u2026" ? "Unknown chat" : raw;
            return (
              <button
                key={s.key}
                onClick={() => openSession(s.key)}
                className="w-full text-left px-5 py-1.5 text-[13px] text-sidebar-foreground truncate hover:bg-sidebar-accent transition-colors"
                title={title}
              >
                {title}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

const navItems: NavItem[] = [
  { to: "/", label: "Chat", icon: MessageSquare },
  { to: "/jobs", label: "Jobs", icon: CheckSquare },
  { to: "/workspaces", label: "Workspaces", icon: HardDrive },
  { to: "/agents", label: "Agents", icon: Bot },
  { to: "/activity", label: "Messages", icon: Activity },
  { to: "/skills", label: "Skills", icon: Sparkles },
  { to: "/usage", label: "Usage", icon: BarChart3 },
  { to: "/voice", label: "Voice", icon: Phone, devOnly: true },
  { to: "/debug/sessions", label: "Sessions", icon: Bug, devOnly: true },
];

export default function Sidebar() {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();
  const { devMode } = useDevMode();
  const { resetChat } = useSession();
  const { settings: siteSettings, initials } = useSiteSettings();
  const visibleNavItems = useMemo(
    () => navItems.filter((item) => !item.devOnly || devMode),
    [devMode],
  );

  useEffect(() => {
    setMobileOpen(false);
  }, [location.pathname]);

  const sidebarContent = (
    <>
      <div className="flex items-center gap-2 px-4 h-14 border-b border-sidebar-border">
        <div className="w-7 h-7 rounded-lg bg-primary flex items-center justify-center">
          <span className="text-primary-foreground font-bold text-sm">{siteSettings.siteName.charAt(0).toUpperCase() || "A"}</span>
        </div>
        {!collapsed && <span className="font-semibold text-sidebar-foreground text-sm tracking-tight">{siteSettings.siteName}</span>}
        <button
          onClick={() => setCollapsed(!collapsed)}
          className="ml-auto text-muted-foreground hover:text-foreground transition-colors hidden md:block"
        >
          <ChevronLeft className={`w-4 h-4 transition-transform ${collapsed ? "rotate-180" : ""}`} />
        </button>
        <button
          onClick={() => setMobileOpen(false)}
          className="ml-auto text-muted-foreground hover:text-foreground transition-colors md:hidden"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <nav className="py-2 px-2 space-y-0.5 shrink-0">
        {visibleNavItems.map((item) => {
          const isActive = item.to === "/"
            ? location.pathname === "/" || location.pathname.startsWith("/chat/")
            : location.pathname === item.to;
          return (
            <NavLink
              key={item.to}
              to={item.to}
              onClick={(e) => {
                if (item.to === "/") {
                  e.preventDefault();
                  resetChat();
                  navigate("/");
                }
              }}
              className={`flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors ${
                isActive ? "bg-sidebar-accent text-primary" : "text-sidebar-foreground hover:bg-sidebar-accent"
              }`}
            >
              <item.icon className="w-[18px] h-[18px] shrink-0" />
              {(!collapsed || mobileOpen) && <span>{item.label}</span>}
            </NavLink>
          );
        })}
      </nav>

      {/* Recent chats -- virtual scrolled, fills remaining space */}
      {(!collapsed || mobileOpen) && <SidebarRecentChats />}

      <div className="border-t border-sidebar-border p-2">
        <div className="flex items-center gap-3 px-3 py-2">
          <div className="w-7 h-7 rounded-full bg-muted flex items-center justify-center shrink-0">
            <span className="text-xs font-medium text-muted-foreground">{initials}</span>
          </div>
          {(!collapsed || mobileOpen) && (
            <>
              <span className="text-sm font-medium text-sidebar-foreground truncate flex-1">{siteSettings.userName}</span>
              <div className="flex items-center gap-0.5">
                <NavLink
                  to="/settings"
                  className={({ isActive }) =>
                    `p-1.5 rounded-md transition-colors ${
                      isActive ? "text-primary bg-sidebar-accent" : "text-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-accent"
                    }`
                  }
                >
                  <Settings className="w-4 h-4" />
                </NavLink>
                <button className="p-1.5 rounded-md text-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-accent transition-colors">
                  <LogOut className="w-4 h-4" />
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );

  return (
    <>
      <button
        onClick={() => setMobileOpen(true)}
        className="fixed top-0 left-0 z-50 h-14 px-4 flex items-center justify-center md:hidden"
      >
        <Menu className="w-6 h-6 text-muted-foreground" />
      </button>

      {mobileOpen && <div className="fixed inset-0 bg-black/50 z-40 md:hidden" onClick={() => setMobileOpen(false)} />}

      <aside
        className={`fixed inset-y-0 left-0 z-50 flex flex-col bg-sidebar border-r border-sidebar-border w-[80vw] max-w-72 transition-transform duration-200 md:hidden ${
          mobileOpen ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        {sidebarContent}
      </aside>

      <aside
        className={`hidden md:flex flex-col bg-sidebar border-r border-sidebar-border h-screen sticky top-0 transition-all duration-200 ${
          collapsed ? "w-16" : "w-56"
        }`}
      >
        {sidebarContent}
      </aside>
    </>
  );
}
