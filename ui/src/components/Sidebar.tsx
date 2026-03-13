import { useEffect, useMemo, useState } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { Activity, BarChart3, Bot, Bug, CheckSquare, ChevronLeft, HardDrive, LogOut, Menu, MessageSquare, Settings, Sparkles, X, Phone } from "lucide-react";
import { useDevMode } from "@/contexts/DevModeContext";
import { useSession } from "@/contexts/SessionContext";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";

type NavItem = { to: string; label: string; icon: typeof MessageSquare; devOnly?: boolean };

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

      <nav className="flex-1 py-2 px-2 space-y-0.5">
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
        className="fixed top-3 left-3 z-50 w-10 h-10 rounded-lg bg-card border border-border flex items-center justify-center md:hidden shadow-sm"
      >
        <Menu className="w-5 h-5 text-foreground" />
      </button>

      {mobileOpen && <div className="fixed inset-0 bg-black/50 z-40 md:hidden" onClick={() => setMobileOpen(false)} />}

      <aside
        className={`fixed inset-y-0 left-0 z-50 flex flex-col bg-sidebar border-r border-sidebar-border w-56 transition-transform duration-200 md:hidden ${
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
