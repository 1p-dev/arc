import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { Activity, BarChart3, Bot, Bug, CheckSquare, ChevronDown, ChevronLeft, Clock, FileText, HardDrive, List, Loader2, LogOut, Menu, MessageSquare, MoreHorizontal, Pencil, Pin, Search, Settings, Sparkles, Trash2, Wrench, X, Phone } from "lucide-react";
import { useDevMode } from "@/contexts/DevModeContext";
import { useSession } from "@/contexts/SessionContext";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { useAgentList } from "@/monitors/hooks";
import type { TaggedSessionRow } from "@/monitors/hooks";
import { GatewayContext } from "@/gateway/store";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { sessionTitle } from "@/components/SessionRow";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

type NavItem = { to: string; label: string; icon: typeof MessageSquare };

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
// Sidebar sessions fetch via session index
// ---------------------------------------------------------------------------

const SIDEBAR_SESSIONS_LIMIT = 100;

const SIDEBAR_POLL_INTERVAL = 120_000; // refresh every 2 mins

type SidebarSession = TaggedSessionRow & { isPinned: boolean; pinLabel: string | null };

function useSidebarSessions(agents: { id: string }[]) {
  const gw = useContext(GatewayContext);
  const [sessions, setSessions] = useState<SidebarSession[]>([]);
  const [loading, setLoading] = useState(true);
  const fetchRef = useRef(0);

  const hasAgents = agents.length > 0;

  const doFetch = useCallback(() => {
    if (!hasAgents || gw.status !== "connected") { setSessions([]); setLoading(false); return; }
    const id = ++fetchRef.current;
    setLoading(true);
    gw.request("session_index.list", {
      agentId: "main",
      limit: SIDEBAR_SESSIONS_LIMIT,
      orderBy: "lastTextAt",
      order: "desc",
      slim: true,
      minMessages: 1,
      includeTotal: false,
    }).then(
      (res) => {
        if (fetchRef.current !== id) return;
        if (!res.ok || !res.payload) { setSessions([]); setLoading(false); return; }
        const rows = ((res.payload as any).sessions ?? []) as Array<{
          sessionKey: string; agentId: string | null; title: string | null;
          isPinned: boolean; pinLabel: string | null;
          kind: string | null; model: string | null; lastText: string | null;
          lastTextAt: string | null; updatedAt: string; createdAt: string;
        }>;
        setSessions(rows.map((r) => ({
          key: r.sessionKey,
          kind: r.kind ?? "direct",
          label: r.title ?? undefined,
          lastMessagePreview: r.lastText ?? undefined,
          updatedAt: r.lastTextAt ? new Date(r.lastTextAt).getTime() : r.updatedAt ? new Date(r.updatedAt).getTime() : null,
          model: r.model ?? undefined,
          agentId: r.agentId ?? undefined,
          isPinned: !!r.isPinned,
          pinLabel: r.pinLabel ?? null,
        })));
        setLoading(false);
      },
      () => {
        if (fetchRef.current !== id) return;
        setSessions([]);
        setLoading(false);
      },
    );
  }, [gw, hasAgents]);

  // Initial fetch + refetch on gateway reconnect
  useEffect(() => {
    doFetch();
    const unsub = gw.onStatus((status) => {
      if (status === "connected") doFetch();
    });
    return unsub;
  }, [gw, doFetch]);

  // Light polling so new chats appear without manual refresh
  useEffect(() => {
    const timer = setInterval(doFetch, SIDEBAR_POLL_INTERVAL);
    return () => clearInterval(timer);
  }, [doFetch]);

  // Refetch immediately when session_index changes (pin/unpin, title rename, etc.)
  useOrchestrationEvents(useCallback((event) => {
    if (event.type === "session_index.updated") doFetch();
  }, [doFetch]));

  return { sessions, loading, refetch: doFetch };
}

// ---------------------------------------------------------------------------
// Sidebar recent chats -- native scroll with sticky day headers + pin toggle
// ---------------------------------------------------------------------------

const SIDEBAR_PINNED_KEY = "aa:sidebarPinned";

function displayTitle(raw: string): string {
  return raw === "..." || raw === "\u2026" ? "Unknown chat" : raw;
}

type SessionMenuAction = "pin" | "unpin" | "rename" | "delete";

function SessionActions({ isPinned, onAction, side = "right" }: { isPinned: boolean; onAction: (a: SessionMenuAction) => void; side?: "top" | "bottom" | "left" | "right" }) {
  return (
    <DropdownMenuContent align="end" side={side} className="min-w-[140px]" arrow>
      <DropdownMenuItem onClick={() => onAction(isPinned ? "unpin" : "pin")}>
        <Pin className="w-3.5 h-3.5 mr-2" />
        {isPinned ? "Unpin" : "Pin"}
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => onAction("rename")}>
        <Pencil className="w-3.5 h-3.5 mr-2" />
        Rename
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={() => onAction("delete")} className="text-destructive focus:text-destructive">
        <Trash2 className="w-3.5 h-3.5 mr-2" />
        Delete
      </DropdownMenuItem>
    </DropdownMenuContent>
  );
}

function SidebarRecentChats() {
  const agents = useAgentList();
  const navigate = useNavigate();
  const { continueSession } = useSession();
  const gw = useContext(GatewayContext);

  const [showPinned, setShowPinned] = useState(() => localStorage.getItem(SIDEBAR_PINNED_KEY) === "1");
  const { sessions, loading, refetch } = useSidebarSessions(agents);
  const mainAgent = useMemo(() => agents.find((a) => a.id === "main"), [agents]);
  const agentName = mainAgent?.name || mainAgent?.identity?.name || "Main";

  // Derive pinned items from the same index data
  const serverPinnedSessions = useMemo(() => sessions.filter((s) => s.isPinned), [sessions]);
  const pinnedKeys = useMemo(() => new Set(serverPinnedSessions.map((s) => s.key)), [serverPinnedSessions]);

  // Track in-flight pin/unpin for spinner feedback
  const [busyKeys, setBusyKeys] = useState<Set<string>>(new Set());

  // Optimistic pin/unpin state so the UI updates instantly
  const [optimisticPins, setOptimisticPins] = useState<Set<string>>(new Set());
  const [optimisticUnpins, setOptimisticUnpins] = useState<Set<string>>(new Set());
  const effectivePinnedKeys = useMemo(() => {
    const merged = new Set(pinnedKeys);
    optimisticPins.forEach((k) => merged.add(k));
    optimisticUnpins.forEach((k) => merged.delete(k));
    return merged;
  }, [pinnedKeys, optimisticPins, optimisticUnpins]);

  // Pinned sessions for the pinned view (includes optimistic pins, excludes optimistic unpins)
  const pinnedSessions = useMemo(() => {
    const fromServer = serverPinnedSessions.filter((s) => !optimisticUnpins.has(s.key));
    const extra = sessions.filter((s) => optimisticPins.has(s.key) && !pinnedKeys.has(s.key));
    return [...fromServer, ...extra];
  }, [serverPinnedSessions, sessions, optimisticPins, optimisticUnpins, pinnedKeys]);

  // Clear optimistic state once server catches up
  useEffect(() => {
    if (optimisticPins.size === 0 && optimisticUnpins.size === 0) return;
    setOptimisticPins((prev) => {
      const next = new Set<string>();
      prev.forEach((k) => { if (!pinnedKeys.has(k)) next.add(k); });
      return next.size === prev.size ? prev : next;
    });
    setOptimisticUnpins((prev) => {
      const next = new Set<string>();
      prev.forEach((k) => { if (pinnedKeys.has(k)) next.add(k); });
      return next.size === prev.size ? prev : next;
    });
  }, [pinnedKeys, optimisticPins, optimisticUnpins]);

  const groups = useMemo(() => groupByDay(sessions), [sessions]);

  // Track which day header is currently "stuck" at the top so we only show the pin icon there
  const scrollRef = useRef<HTMLDivElement>(null);
  const headerRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const [stickyIndex, setStickyIndex] = useState(0);

  useEffect(() => {
    if (showPinned) return; // no sticky tracking needed in pinned view
    const container = scrollRef.current;
    if (!container || groups.length <= 1) { setStickyIndex(0); return; }
    const updateSticky = () => {
      const top = container.getBoundingClientRect().top;
      let closest = 0;
      let closestDist = Infinity;
      headerRefs.current.forEach((el, idx) => {
        const dist = Math.abs(el.getBoundingClientRect().top - top);
        if (dist < closestDist) { closestDist = dist; closest = idx; }
      });
      setStickyIndex(closest);
    };
    // Recalculate immediately so stickyIndex is correct after toggling back from pinned view
    updateSticky();
    container.addEventListener("scroll", updateSticky, { passive: true });
    return () => container.removeEventListener("scroll", updateSticky);
  }, [groups.length, showPinned]);

  const togglePinned = () => {
    const next = !showPinned;
    setShowPinned(next);
    localStorage.setItem(SIDEBAR_PINNED_KEY, next ? "1" : "0");
  };

  const openSession = (key: string) => {
    void continueSession(key);
    navigate(`/chat/${key.split(":").join("/")}`, { replace: true });
  };

  const handlePin = (key: string, title: string) => {
    setBusyKeys((prev) => new Set(prev).add(key));
    setOptimisticPins((prev) => new Set(prev).add(key));
    void gw.request("session_index.pin", { sessionKey: key, label: title }).then(() => refetch()).finally(() => {
      setBusyKeys((prev) => { const next = new Set(prev); next.delete(key); return next; });
    });
  };

  const handleUnpin = (key: string) => {
    setBusyKeys((prev) => new Set(prev).add(key));
    setOptimisticUnpins((prev) => new Set(prev).add(key));
    void gw.request("session_index.unpin", { sessionKey: key }).then(() => refetch()).finally(() => {
      setBusyKeys((prev) => { const next = new Set(prev); next.delete(key); return next; });
    });
  };

  const handleDelete = (key: string) => {
    void gw.request("session_index.delete", { sessionKey: key }).then(() => refetch());
  };

  // Inline rename state
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);

  const startRename = (key: string, currentTitle: string) => {
    setRenamingKey(key);
    setRenameValue(currentTitle);
    setTimeout(() => renameInputRef.current?.select(), 50);
  };

  const confirmRename = () => {
    const trimmed = renameValue.trim();
    if (trimmed && renamingKey) {
      void gw.request("session_index.setTitle", { sessionKey: renamingKey, title: trimmed }).then(() => refetch());
    }
    setRenamingKey(null);
  };

  const onMenuAction = (action: SessionMenuAction, key: string, isPinned: boolean, title: string) => {
    switch (action) {
      case "pin": handlePin(key, title); break;
      case "unpin": handleUnpin(key); break;
      case "rename": startRename(key, title); break;
      case "delete": handleDelete(key); break;
    }
  };

  if (loading && sessions.length === 0) {
    return <div className="flex-1 min-h-0" />;
  }

  return (
    <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto scrollbar-thin pl-2 mt-4">
      {showPinned ? (
        <>
          {/* Pinned header */}
          <div className="sticky top-0 z-10 flex items-center gap-2 px-2 pt-3 pb-1 bg-sidebar">
            <button
              onClick={() => navigate("/search?scope=sessions")}
              className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap hover:text-foreground transition-colors"
            >
              Pinned
            </button>
            <div className="h-px flex-1 bg-sidebar-border" />
            <button
              onClick={togglePinned}
              className="text-muted-foreground hover:text-foreground transition-colors shrink-0 mr-1"
              title="Show recent chats"
            >
              <List className="w-3 h-3" />
            </button>
          </div>
          {pinnedSessions.length === 0 ? (
            <div className="px-3 py-4 text-[13px] text-muted-foreground">No pinned chats</div>
          ) : (
            <div className="space-y-0.5">
              {pinnedSessions.map((s) => {
                const title = displayTitle(s.pinLabel || s.label || s.key);
                if (renamingKey === s.key) {
                  return (
                    <div key={s.key} className="px-3 py-1.5">
                      <input
                        ref={renameInputRef}
                        value={renameValue}
                        onChange={(e) => setRenameValue(e.target.value)}
                        onKeyDown={(e) => { if (e.key === "Enter") confirmRename(); if (e.key === "Escape") setRenamingKey(null); }}
                        onBlur={confirmRename}
                        className="w-full text-[13px] bg-sidebar-accent rounded px-2 py-1 outline-none ring-1 ring-primary"
                      />
                    </div>
                  );
                }
                return (
                  <div key={s.key} className="group relative">
                    <button
                      onClick={() => openSession(s.key)}
                      className="w-full text-left px-3 py-2 rounded-lg text-[13px] text-sidebar-foreground truncate hover:bg-sidebar-accent transition-colors"
                      title={title}
                    >
                      {title}
                    </button>
                    {busyKeys.has(s.key) ? (
                      <span className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-muted-foreground">
                        <Loader2 className="w-3 h-3 animate-spin" />
                      </span>
                    ) : (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button
                            onClick={(e) => e.stopPropagation()}
                            className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 ml-2 rounded-full bg-sidebar opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100 data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground text-muted-foreground hover:text-foreground hover:bg-sidebar-accent transition-opacity"
                          >
                            <MoreHorizontal className="w-3.5 h-3.5" />
                          </button>
                        </DropdownMenuTrigger>
                        <SessionActions isPinned onAction={(a) => onMenuAction(a, s.key, true, title)} />
                      </DropdownMenu>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      ) : (
        <>
          {groups.length === 0 ? (
            <div className="px-3 py-4 text-[13px] text-muted-foreground">No chats yet</div>
          ) : (
            groups.map((group, gi) => (
              <div key={group.label}>
                {/* Sticky day header */}
                <div
                  ref={(el) => { if (el) headerRefs.current.set(gi, el); else headerRefs.current.delete(gi); }}
                  className="sticky top-0 z-10 flex items-center gap-2 px-2 pt-3 pb-1 bg-sidebar"
                >
                  <button
                    onClick={() => navigate("/search?scope=sessions")}
                    className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap hover:text-foreground transition-colors"
                  >
                    {gi === 0 ? `${group.label} (${agentName})` : group.label}
                  </button>
                  <div className="h-px flex-1 bg-sidebar-border" />
                  {stickyIndex === gi && (
                    <button
                      onClick={togglePinned}
                      className={`transition-colors shrink-0 ${effectivePinnedKeys.size > 0 ? "text-muted-foreground hover:text-foreground" : "text-muted-foreground/40"}`}
                      title={effectivePinnedKeys.size > 0 ? "Show pinned chats" : "No pinned chats"}
                    >
                      <Pin className="w-3 h-3" />
                    </button>
                  )}
                </div>
                {/* Session items */}
                <div className="space-y-0.5">
                  {group.sessions.map((s) => {
                    const raw = s.pinLabel || sessionTitle(s);
                    const title = displayTitle(raw);
                    const isPinned = effectivePinnedKeys.has(s.key);
                    if (renamingKey === s.key) {
                      return (
                        <div key={s.key} className="px-3 py-1.5">
                          <input
                            ref={renameInputRef}
                            value={renameValue}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onKeyDown={(e) => { if (e.key === "Enter") confirmRename(); if (e.key === "Escape") setRenamingKey(null); }}
                            onBlur={confirmRename}
                            className="w-full text-[13px] bg-sidebar-accent rounded px-2 py-1 outline-none ring-1 ring-primary"
                          />
                        </div>
                      );
                    }
                    return (
                      <div key={s.key} className="group relative">
                        <button
                          onClick={() => openSession(s.key)}
                          className="w-full text-left px-3 py-2 rounded-lg text-[13px] text-sidebar-foreground truncate hover:bg-sidebar-accent transition-colors flex items-center gap-1.5"
                          title={title}
                        >
                          {isPinned && <Pin className="w-3 h-3 text-muted-foreground shrink-0" />}
                          <span className="truncate">{title}</span>
                        </button>
                        {busyKeys.has(s.key) ? (
                          <span className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-muted-foreground">
                            <Loader2 className="w-3 h-3 animate-spin" />
                          </span>
                        ) : (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <button
                                onClick={(e) => e.stopPropagation()}
                                className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 ml-2 rounded-full bg-sidebar opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100 data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground text-muted-foreground hover:text-foreground hover:bg-sidebar-accent transition-opacity"
                              >
                                <MoreHorizontal className="w-3.5 h-3.5" />
                              </button>
                            </DropdownMenuTrigger>
                            <SessionActions isPinned={isPinned} onAction={(a) => onMenuAction(a, s.key, isPinned, title)} />
                          </DropdownMenu>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </>
      )}
      {/* Search all chats link */}
      <button
        onClick={() => navigate("/search?scope=sessions")}
        className="flex items-center gap-2 px-3 py-1.5 rounded-lg text-[12px] text-muted-foreground hover:text-foreground hover:bg-sidebar-accent transition-colors w-full"
      >
        <Search className="w-3.5 h-3.5 shrink-0" />
        <span>Search all chats</span>
      </button>
    </div>
  );
}

type NavGroup = NavItem & { children?: NavItem[] };

const navItems: NavGroup[] = [
  { to: "/", label: "Chat", icon: MessageSquare },
  { to: "/jobs", label: "Jobs", icon: CheckSquare, children: [
    { to: "/activity", label: "Messages", icon: Activity },
  ]},
  { to: "/agents", label: "Agents", icon: Bot, children: [
    { to: "/skills", label: "Skills", icon: Sparkles },
  ]},
];

const manageNavItems: NavItem[] = [
  { to: "/workspaces", label: "Workspaces", icon: HardDrive },
  { to: "/cron", label: "Cron Jobs", icon: Clock },
  { to: "/usage", label: "Usage", icon: BarChart3 },
];

const devNavItems: NavItem[] = [
  { to: "/debug/sessions", label: "Sessions", icon: List },
  { to: "/debug/logs", label: "System Logs", icon: FileText },
  { to: "/voice", label: "Voice", icon: Phone },
];

const NAV_GROUP_KEY = "aa:navGroupOpen";
const MANAGE_MENU_KEY = "aa:manageMenuOpen";
const DEV_MENU_KEY = "aa:devMenuOpen";
const SIDEBAR_WIDTH_KEY = "aa:sidebarWidth";
const SIDEBAR_DEFAULT_WIDTH = 256;
const SIDEBAR_MIN_WIDTH = Math.round(SIDEBAR_DEFAULT_WIDTH * 0.8); // -20%
const SIDEBAR_MAX_WIDTH = Math.round(SIDEBAR_DEFAULT_WIDTH * 1.2); // +20%

export default function Sidebar() {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = localStorage.getItem(SIDEBAR_WIDTH_KEY);
    if (saved) { const n = parseInt(saved, 10); if (n >= SIDEBAR_MIN_WIDTH && n <= SIDEBAR_MAX_WIDTH) return n; }
    return SIDEBAR_DEFAULT_WIDTH;
  });
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const latestWidthRef = useRef(sidebarWidth);
  latestWidthRef.current = sidebarWidth;

  const onDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    dragRef.current = { startX: e.clientX, startWidth: latestWidthRef.current };
    const onMove = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      const delta = ev.clientX - dragRef.current.startX;
      const newWidth = Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, dragRef.current.startWidth + delta));
      setSidebarWidth(newWidth);
      latestWidthRef.current = newWidth;
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(latestWidthRef.current));
      dragRef.current = null;
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }, []);

  const [navGroupOpen, setNavGroupOpen] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem(NAV_GROUP_KEY) || "{}"); } catch { return {}; }
  });
  const [manageMenuOpen, setManageMenuOpen] = useState(() => localStorage.getItem(MANAGE_MENU_KEY) !== "0");
  const [devMenuOpen, setDevMenuOpen] = useState(() => localStorage.getItem(DEV_MENU_KEY) === "1");
  const location = useLocation();
  const navigate = useNavigate();
  const { devMode } = useDevMode();
  const { resetChat } = useSession();
  const { settings: siteSettings, initials } = useSiteSettings();
  const visibleNavItems = navItems;

  const toggleNavGroup = useCallback((key: string) => {
    setNavGroupOpen((prev) => {
      const next = { ...prev, [key]: !(prev[key] ?? true) };
      localStorage.setItem(NAV_GROUP_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  const toggleManageMenu = useCallback(() => {
    setManageMenuOpen((prev) => {
      const next = !prev;
      localStorage.setItem(MANAGE_MENU_KEY, next ? "1" : "0");
      return next;
    });
  }, []);

  const toggleDevMenu = useCallback(() => {
    setDevMenuOpen((prev) => {
      const next = !prev;
      localStorage.setItem(DEV_MENU_KEY, next ? "1" : "0");
      return next;
    });
  }, []);

  const isManageItemActive = manageNavItems.some((item) => location.pathname === item.to || location.pathname.startsWith(item.to + "/"));
  const isDevItemActive = devNavItems.some((item) => location.pathname === item.to || location.pathname.startsWith(item.to + "/"));

  useEffect(() => {
    setMobileOpen(false);
  }, [location.pathname]);

  const sidebarContent = (
    <>
      <div className={`flex items-center h-14 border-b border-sidebar-border ${collapsed ? "justify-center px-2" : "gap-2 px-4"}`}>
        <button
          onClick={() => setCollapsed(!collapsed)}
          className="w-7 h-7 rounded-lg bg-primary flex items-center justify-center shrink-0 cursor-pointer hidden md:flex"
          title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
        >
          <span className="text-primary-foreground font-bold text-sm">{siteSettings.siteName.charAt(0).toUpperCase() || "A"}</span>
        </button>
        <div className="w-7 h-7 rounded-lg bg-primary flex items-center justify-center shrink-0 md:hidden">
          <span className="text-primary-foreground font-bold text-sm">{siteSettings.siteName.charAt(0).toUpperCase() || "A"}</span>
        </div>
        {!collapsed && <span className="font-semibold text-sidebar-foreground text-sm tracking-tight">{siteSettings.siteName}</span>}
        {!collapsed && (
          <button
            onClick={() => setCollapsed(true)}
            className="ml-auto text-muted-foreground hover:text-foreground transition-colors hidden md:block"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
        )}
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
            <div key={item.to}>
              <div className="relative">
                <NavLink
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
                  {(!collapsed || mobileOpen) && (
                    <>
                      <span className="flex-1">{item.label}</span>
                      {item.children && (
                        <ChevronDown
                          className={`w-3.5 h-3.5 text-muted-foreground transition-transform ${(navGroupOpen[item.to] ?? false) ? "" : "-rotate-90"}`}
                        />
                      )}
                    </>
                  )}
                </NavLink>
                {item.children && (!collapsed || mobileOpen) && (
                  <span
                    className="absolute right-0 top-0 w-1/4 h-full cursor-pointer"
                    onClick={(e) => { e.preventDefault(); e.stopPropagation(); toggleNavGroup(item.to); }}
                  />
                )}
              </div>
              {item.children && (navGroupOpen[item.to] ?? false) && (!collapsed || mobileOpen) && item.children.map((child) => {
                const childActive = location.pathname === child.to || location.pathname.startsWith(child.to + "/");
                return (
                  <NavLink
                    key={child.to}
                    to={child.to}
                    className={`flex items-center gap-3 pl-7 pr-3 py-1.5 rounded-lg text-sm font-medium transition-colors ${
                      childActive ? "bg-sidebar-accent text-primary" : "text-sidebar-foreground hover:bg-sidebar-accent"
                    }`}
                  >
                    <child.icon className="w-4 h-4 shrink-0" />
                    <span>{child.label}</span>
                  </NavLink>
                );
              })}
            </div>
          );
        })}
        <button
          onClick={toggleManageMenu}
          className={`flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors w-full ${
            isManageItemActive && !manageMenuOpen ? "bg-sidebar-accent text-primary" : "text-sidebar-foreground hover:bg-sidebar-accent"
          }`}
        >
          <Wrench className="w-[18px] h-[18px] shrink-0" />
          {(!collapsed || mobileOpen) && (
            <>
              <span className="flex-1 text-left">Manage</span>
              <ChevronDown className={`w-3.5 h-3.5 text-muted-foreground transition-transform ${manageMenuOpen ? "" : "-rotate-90"}`} />
            </>
          )}
        </button>
        {manageMenuOpen && (!collapsed || mobileOpen) && manageNavItems.map((item) => {
          const isActive = location.pathname === item.to || location.pathname.startsWith(item.to + "/");
          return (
            <NavLink
              key={item.to}
              to={item.to}
              className={`flex items-center gap-3 pl-7 pr-3 py-1.5 rounded-lg text-sm font-medium transition-colors ${
                isActive ? "bg-sidebar-accent text-primary" : "text-sidebar-foreground hover:bg-sidebar-accent"
              }`}
            >
              <item.icon className="w-4 h-4 shrink-0" />
              <span>{item.label}</span>
            </NavLink>
          );
        })}
        {devMode && (
          <>
            <button
              onClick={toggleDevMenu}
              className={`flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors w-full ${
                isDevItemActive && !devMenuOpen ? "bg-sidebar-accent text-primary" : "text-sidebar-foreground hover:bg-sidebar-accent"
              }`}
            >
              <Bug className="w-[18px] h-[18px] shrink-0" />
              {(!collapsed || mobileOpen) && (
                <>
                  <span className="flex-1 text-left">Advanced</span>
                  <ChevronDown className={`w-3.5 h-3.5 text-muted-foreground transition-transform ${devMenuOpen ? "" : "-rotate-90"}`} />
                </>
              )}
            </button>
            {devMenuOpen && (!collapsed || mobileOpen) && devNavItems.map((item) => {
              const isActive = location.pathname === item.to || location.pathname.startsWith(item.to + "/");
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  className={`flex items-center gap-3 pl-7 pr-3 py-1.5 rounded-lg text-sm font-medium transition-colors ${
                    isActive ? "bg-sidebar-accent text-primary" : "text-sidebar-foreground hover:bg-sidebar-accent"
                  }`}
                >
                  <item.icon className="w-4 h-4 shrink-0" />
                  <span>{item.label}</span>
                </NavLink>
              );
            })}
          </>
        )}
      </nav>

      {/* Recent chats -- virtual scrolled, fills remaining space */}
      {(!collapsed || mobileOpen) && <SidebarRecentChats />}

      <div className="border-t border-sidebar-border p-2">
        <div className={`flex items-center gap-3 px-3 py-2 ${collapsed && !mobileOpen ? "justify-center" : ""}`}>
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
        {collapsed && !mobileOpen && (
          <div className="flex justify-center py-1">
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
          </div>
        )}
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
        className={`hidden md:flex flex-col bg-sidebar border-r border-sidebar-border h-screen sticky top-0 overflow-hidden relative ${
          collapsed ? "w-16" : ""
        }`}
        style={collapsed ? undefined : { width: sidebarWidth }}
      >
        {sidebarContent}
        {!collapsed && (
          <div
            onMouseDown={onDragStart}
            className="absolute right-0 top-0 bottom-0 w-1 cursor-col-resize hover:bg-primary/20 transition-colors z-20"
          />
        )}
      </aside>
    </>
  );
}
