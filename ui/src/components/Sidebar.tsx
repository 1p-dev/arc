import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { Activity, Archive, BarChart3, Bot, Bug, CheckSquare, ChevronDown, ChevronLeft, Clock, Contact, FileText, GitFork, HardDrive, List, Loader2, LogOut, Menu, MessageSquare, MoreHorizontal, PanelLeft, Pencil, Pin, PlugZap, Search, Settings, Sparkles, Trash2, Webhook, Workflow, Wrench, X, Phone } from "lucide-react";
import { useActiveFlowRunCount } from "@/hooks/useFlowRuns";
import { useDevMode } from "@/contexts/DevModeContext";
import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { useSession } from "@/contexts/SessionContext";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { useAgentList } from "@/monitors/hooks";
import { BrandMark } from "@/components/BrandMark";
import type { TaggedSessionRow } from "@/monitors/hooks";
import { GatewayContext } from "@/gateway/store";
import { saveConfig, defaultConfig, loadConfig, getApiUrl, isDirectMode } from "@/gateway/settings";
import { createSidecarApi } from "@/gateway/sidecarApi";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { sessionTitle, cleanTitle } from "@/components/SessionRow";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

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
const PINNED_FETCH_LIMIT = 200;

const SIDEBAR_POLL_INTERVAL = 120_000; // refresh every 2 mins

type SidebarSession = TaggedSessionRow & { isPinned: boolean; pinLabel: string | null };

type SessionIndexListRow = {
  sessionKey: string; agentId: string | null; title: string | null;
  isPinned: boolean; pinLabel: string | null;
  kind: string | null; model: string | null; lastText: string | null;
  lastTextAt: string | null; updatedAt: string; createdAt: string;
};

function rowToSidebarSession(r: SessionIndexListRow): SidebarSession {
  return {
    key: r.sessionKey,
    kind: r.kind ?? "direct",
    label: r.title ?? undefined,
    lastMessagePreview: r.lastText ?? undefined,
    updatedAt: r.lastTextAt ? new Date(r.lastTextAt).getTime() : r.updatedAt ? new Date(r.updatedAt).getTime() : null,
    model: r.model ?? undefined,
    agentId: r.agentId ?? undefined,
    isPinned: !!r.isPinned,
    pinLabel: r.pinLabel ?? null,
  };
}

function useSidebarSessions(agents: { id: string }[]) {
  const gw = useContext(GatewayContext);
  const [sessions, setSessions] = useState<SidebarSession[]>([]);
  const [pinned, setPinned] = useState<SidebarSession[]>([]);
  const [loading, setLoading] = useState(true);
  const fetchRef = useRef(0);

  const hasAgents = agents.length > 0;

  const doFetch = useCallback(() => {
    if (!hasAgents || gw.status !== "connected") {
      setSessions([]); setPinned([]); setLoading(false); return;
    }
    const id = ++fetchRef.current;
    setLoading(true);
    // Fetch the recent window and the pinned set in parallel. Pins are
    // fetched independently so they're never hidden when older than the
    // recent-window cutoff.
    Promise.all([
      gw.request("session_index.list", {
        agentId: "main",
        limit: SIDEBAR_SESSIONS_LIMIT,
        orderBy: "lastTextAt",
        order: "desc",
        slim: true,
        minMessages: 1,
        includeTotal: false,
      }),
      gw.request("session_index.list", {
        agentId: "main",
        isPinned: true,
        limit: PINNED_FETCH_LIMIT,
        orderBy: "updatedAt",
        order: "desc",
        slim: true,
        includeTotal: false,
      }),
    ]).then(
      ([recentRes, pinnedRes]) => {
        if (fetchRef.current !== id) return;
        const recentRows = (recentRes.ok && recentRes.payload
          ? ((recentRes.payload as any).sessions ?? [])
          : []) as SessionIndexListRow[];
        const pinnedRows = (pinnedRes.ok && pinnedRes.payload
          ? ((pinnedRes.payload as any).sessions ?? [])
          : []) as SessionIndexListRow[];
        setSessions(recentRows.map(rowToSidebarSession));
        setPinned(pinnedRows.map(rowToSidebarSession));
        setLoading(false);
      },
      () => {
        if (fetchRef.current !== id) return;
        setSessions([]);
        setPinned([]);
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

  return { sessions, pinned, loading, refetch: doFetch };
}

// ---------------------------------------------------------------------------
// Sidebar recent chats -- native scroll with sticky day headers + pin toggle
// ---------------------------------------------------------------------------

function displayTitle(raw: string): string {
  return raw === "..." || raw === "\u2026" ? "Unknown chat" : raw;
}

type SessionMenuAction = "pin" | "unpin" | "rename" | "fork" | "delete";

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
      <DropdownMenuItem onClick={() => onAction("fork")}>
        <GitFork className="w-3.5 h-3.5 mr-2" />
        Fork
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={() => onAction("delete")} className="text-destructive focus:text-destructive">
        <Trash2 className="w-3.5 h-3.5 mr-2" />
        Delete
      </DropdownMenuItem>
    </DropdownMenuContent>
  );
}

const PINS_COLLAPSED = 6;
const PINS_EXPANDED = 50;

function SidebarRecentChats() {
  const agents = useAgentList();
  const navigate = useNavigate();
  const { continueSession, forkSession } = useSession();
  const gw = useContext(GatewayContext);

  const { sessions, pinned, loading, refetch } = useSidebarSessions(agents);
  const mainAgent = useMemo(() => agents.find((a) => a.id === "main"), [agents]);
  const agentName = mainAgent?.name || mainAgent?.identity?.name || "Main";

  // Pinned items come from a dedicated `isPinned: true` query so they're not
  // limited to the recent-chats window.
  const serverPinnedSessions = pinned;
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

  // Pinned sessions (includes optimistic pins, excludes optimistic unpins)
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

  // Exclude pinned sessions from the recent groups to avoid duplicates
  const unpinnedSessions = useMemo(() => sessions.filter((s) => !effectivePinnedKeys.has(s.key)), [sessions, effectivePinnedKeys]);
  const groups = useMemo(() => groupByDay(unpinnedSessions), [unpinnedSessions]);

  const [pinsExpanded, setPinsExpanded] = useState(false);
  const visiblePins = pinnedSessions.slice(0, pinsExpanded ? PINS_EXPANDED : PINS_COLLAPSED);
  const hasMorePins = pinnedSessions.length > PINS_COLLAPSED;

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

  const [deleteTarget, setDeleteTarget] = useState<{ key: string; title: string } | null>(null);

  const confirmDelete = () => {
    if (!deleteTarget) return;
    const { key } = deleteTarget;
    setDeleteTarget(null);
    // Remove from OpenClaw session store + transcript files, then from plugin index
    void gw.request("sessions.delete", { key })
      .catch(() => {}) // session may already be gone from the store
      .then(() => gw.request("session_index.delete", { sessionKey: key }))
      .then(() => refetch());
  };

  const handleFork = (key: string) => {
    setBusyKeys((prev) => new Set(prev).add(key));
    void forkSession(key).then((result) => {
      refetch();
      void continueSession(result.sessionKey);
      navigate(`/chat/${result.sessionKey.split(":").join("/")}`, { replace: true });
    }).finally(() => {
      setBusyKeys((prev) => { const next = new Set(prev); next.delete(key); return next; });
    });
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
      case "fork": handleFork(key); break;
      case "delete": setDeleteTarget({ key, title }); break;
    }
  };

  if (loading && sessions.length === 0) {
    return <div className="flex-1 min-h-0" />;
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto scrollbar-thin pl-2 mt-2">
      {/* Pinned section */}
      {pinnedSessions.length > 0 && (
        <>
          <div className="sticky top-0 z-10 flex items-center gap-2 px-2 pt-2 pb-0.5 bg-sidebar">
            <button
              onClick={() => navigate("/search?scope=sessions&pinned=1")}
              className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap hover:text-foreground transition-colors"
            >
              Pinned
            </button>
            <div className="h-px flex-1 bg-sidebar-border" />
            {hasMorePins && !pinsExpanded && (
              <button
                onClick={() => setPinsExpanded(true)}
                className="flex items-center gap-0.5 text-[11px] font-normal text-muted-foreground/50 whitespace-nowrap hover:text-foreground transition-colors"
              >
                more <ChevronDown className="w-3 h-3" />
              </button>
            )}
          </div>
          <div className="space-y-0.5">
            {visiblePins.map((s) => {
              const title = displayTitle(cleanTitle(s.label || s.pinLabel || s.key) || s.key);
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
                <div key={s.key} className="group relative rounded-lg hover:bg-sidebar-accent has-[[data-state=open]]:bg-sidebar-accent transition-colors">
                  <button
                    onClick={() => openSession(s.key)}
                    className="w-full text-left px-3 py-1.5 text-[13px] text-sidebar-foreground truncate"
                    title={title}
                  >
                    {title}
                  </button>
                  {busyKeys.has(s.key) ? (
                    <span className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-muted-foreground">
                      <Loader2 className="w-3 h-3 animate-spin" />
                    </span>
                  ) : (
                    <DropdownMenu modal={false}>
                      <DropdownMenuTrigger asChild>
                        <button
                          onClick={(e) => e.stopPropagation()}
                          className="absolute right-0 top-0 bottom-0 flex items-center pl-5 pr-1.5 rounded-r-lg opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100 text-muted-foreground hover:text-foreground data-[state=open]:text-foreground transition-opacity focus:outline-none bg-gradient-to-r from-transparent to-sidebar-accent to-40% [&>span]:hover:bg-white [&[data-state=open]>span]:bg-white"
                        >
                          <span className="rounded-full p-0.5"><MoreHorizontal className="w-3.5 h-3.5" /></span>
                        </button>
                      </DropdownMenuTrigger>
                      <SessionActions isPinned onAction={(a) => onMenuAction(a, s.key, true, title)} />
                    </DropdownMenu>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
      {/* Recent chats grouped by day */}
      {groups.length === 0 ? (
        <div className="px-3 py-4 text-[13px] text-muted-foreground">No chats yet</div>
      ) : (
        groups.map((group, gi) => (
          <div key={group.label}>
            <div className="sticky top-0 z-10 flex items-center gap-2 px-2 pt-2 pb-0.5 bg-sidebar">
              <button
                onClick={() => navigate("/search?scope=sessions")}
                className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap hover:text-foreground transition-colors"
              >
                {gi === 0 ? `${group.label} (${agentName})` : group.label}
              </button>
              <div className="h-px flex-1 bg-sidebar-border" />
            </div>
            <div className="space-y-0.5">
              {group.sessions.map((s) => {
                const raw = sessionTitle(s) || cleanTitle(s.pinLabel ?? "") || s.key;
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
                  <div key={s.key} className="group relative rounded-lg hover:bg-sidebar-accent has-[[data-state=open]]:bg-sidebar-accent transition-colors">
                    <button
                      onClick={() => openSession(s.key)}
                      className="w-full text-left px-3 py-1.5 text-[13px] text-sidebar-foreground truncate flex items-center gap-1.5"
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
                      <DropdownMenu modal={false}>
                        <DropdownMenuTrigger asChild>
                          <button
                            onClick={(e) => e.stopPropagation()}
                            className="absolute right-0 top-0 bottom-0 flex items-center pl-5 pr-1.5 rounded-r-lg opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100 text-muted-foreground hover:text-foreground data-[state=open]:text-foreground transition-opacity focus:outline-none bg-gradient-to-r from-transparent to-sidebar-accent to-40% [&>span]:hover:bg-white [&[data-state=open]>span]:bg-white"
                          >
                            <span className="rounded-full p-0.5"><MoreHorizontal className="w-3.5 h-3.5" /></span>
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
      {/* Search all chats link */}
      <button
        onClick={() => navigate("/search?scope=sessions")}
        className="flex items-center gap-2 px-3 py-1.5 rounded-lg text-[12px] text-muted-foreground hover:text-foreground hover:bg-sidebar-accent transition-colors w-full"
      >
        <Search className="w-3.5 h-3.5 shrink-0" />
        <span>Search all chats</span>
      </button>

      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete chat</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete "{deleteTarget?.title}" and its transcript from disk. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmDelete}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

type NavGroup = NavItem & { children?: NavItem[] };

const navItems: NavGroup[] = [
  { to: "/", label: "New Chat", icon: MessageSquare },
  { to: "/jobs", label: "Jobs", icon: CheckSquare, children: [
    { to: "/activity", label: "Messages", icon: Activity },
  ]},
  { to: "/manage/flows", label: "Flows", icon: Workflow },
  { to: "/agents", label: "Agents", icon: Bot, children: [
    { to: "/skills", label: "Skills", icon: Sparkles },
  ]},
];

const manageNavItems: NavItem[] = [
  { to: "/workspaces", label: "Workspaces", icon: HardDrive },
  { to: "/cron", label: "Scheduled Jobs", icon: Clock },
  { to: "/manage/contacts", label: "Contacts", icon: Contact },
  { to: "/manage/webhooks", label: "Webhooks", icon: Webhook },
  { to: "/manage/alerts", label: "Alerts", icon: MessageSquare },
  { to: "/manage/messaging", label: "Messaging", icon: PlugZap },
  { to: "/usage", label: "Usage", icon: BarChart3 },
];

const devNavItems: NavItem[] = [
  { to: "/debug/sessions", label: "Sessions", icon: List },
  { to: "/debug/logs", label: "System Logs", icon: FileText },
  { to: "/voice", label: "Voice", icon: Phone },
];

// Always-on items under the Advanced menu (not gated by dev-mode).
const advancedNavItems: NavItem[] = [
  { to: "/backups", label: "Backups", icon: Archive },
];

const OPEN_MENU_KEY = "aa:openMenu";
const SIDEBAR_WIDTH_KEY = "aa:sidebarWidth";
const SIDEBAR_DEFAULT_WIDTH = 256;
const SIDEBAR_MIN_WIDTH = Math.round(SIDEBAR_DEFAULT_WIDTH * 0.8); // -20%
const SIDEBAR_MAX_WIDTH = Math.round(SIDEBAR_DEFAULT_WIDTH * 1.2); // +20%

export default function Sidebar() {
  const { overrideHidden, previewActive, requestHide, requestShow } = useSidebarCollapse();
  const activeFlowRunCount = useActiveFlowRunCount();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = localStorage.getItem(SIDEBAR_WIDTH_KEY);
    if (saved) { const n = parseInt(saved, 10); if (n >= SIDEBAR_MIN_WIDTH && n <= SIDEBAR_MAX_WIDTH) return n; }
    return SIDEBAR_DEFAULT_WIDTH;
  });
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const touchStartX = useRef<number | null>(null);

  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    touchStartX.current = e.touches[0].clientX;
  }, []);

  const handleTouchEnd = useCallback((e: React.TouchEvent) => {
    if (touchStartX.current === null) return;
    const deltaX = e.changedTouches[0].clientX - touchStartX.current;
    if (deltaX < -50) setMobileOpen(false); // swipe left to close
    touchStartX.current = null;
  }, []);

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

  // Accordion: only one menu section open at a time.
  // Value is the menu key (e.g. "/jobs", "/agents", "manage", "dev") or null.
  const [openMenu, setOpenMenu] = useState<string | null>(() => {
    return localStorage.getItem(OPEN_MENU_KEY) || null;
  });
  const location = useLocation();
  const navigate = useNavigate();
  const gateway = useContext(GatewayContext);
  const { devMode } = useDevMode();
  const { resetChat } = useSession();
  const { settings: siteSettings, initials } = useSiteSettings();
  const visibleNavItems = navItems;

  const toggleMenu = useCallback((key: string) => {
    setOpenMenu((prev) => {
      const next = prev === key ? null : key;
      if (next) localStorage.setItem(OPEN_MENU_KEY, next);
      else localStorage.removeItem(OPEN_MENU_KEY);
      return next;
    });
  }, []);

  const manageMenuOpen = openMenu === "manage";
  const devMenuOpen = openMenu === "dev";
  const isManageItemActive = manageNavItems.some((item) => location.pathname === item.to || location.pathname.startsWith(item.to + "/"));
  const isDevItemActive = [...devNavItems, ...advancedNavItems].some((item) => location.pathname === item.to || location.pathname.startsWith(item.to + "/"));

  useEffect(() => {
    setMobileOpen(false);
  }, [location.pathname]);

  const sidebarContent = (
    <>
      <div className={`flex items-center h-14 border-b border-sidebar-border ${collapsed ? "justify-center px-2" : "gap-2 px-4"}`}>
        <button
          onClick={previewActive ? requestHide : () => setCollapsed(!collapsed)}
          className="shrink-0 cursor-pointer hidden md:flex"
          title={previewActive ? "Hide sidebar" : collapsed ? "Expand sidebar" : "Collapse sidebar"}
        >
          <BrandMark
            name={siteSettings.siteName}
            logoDataUrl={siteSettings.siteLogoDataUrl}
            className="h-7 w-7"
          />
        </button>
        <button onClick={() => setMobileOpen(false)} className="shrink-0 md:hidden">
          <BrandMark
            name={siteSettings.siteName}
            logoDataUrl={siteSettings.siteLogoDataUrl}
            className="h-7 w-7"
          />
        </button>
        {!collapsed && <button onClick={() => setMobileOpen(false)} className="font-semibold text-sidebar-foreground text-sm tracking-tight md:pointer-events-none">{siteSettings.siteName}</button>}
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
                          className={`w-3.5 h-3.5 text-muted-foreground transition-transform ${(openMenu === item.to) ? "" : "-rotate-90"}`}
                        />
                      )}
                    </>
                  )}
                </NavLink>
                {item.children && (!collapsed || mobileOpen) && (
                  <span
                    className="absolute right-0 top-0 w-1/4 h-full cursor-pointer"
                    onClick={(e) => { e.preventDefault(); e.stopPropagation(); toggleMenu(item.to); }}
                  />
                )}
              </div>
              {item.children && (openMenu === item.to) && (!collapsed || mobileOpen) && item.children.map((child) => {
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
          onClick={() => toggleMenu("manage")}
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
          const showFlowBadge = item.to === "/manage/flows" && activeFlowRunCount > 0;
          return (
            <NavLink
              key={item.to}
              to={item.to}
              className={`flex items-center gap-3 pl-7 pr-3 py-1.5 rounded-lg text-sm font-medium transition-colors ${
                isActive ? "bg-sidebar-accent text-primary" : "text-sidebar-foreground hover:bg-sidebar-accent"
              }`}
            >
              <item.icon className="w-4 h-4 shrink-0" />
              <span className="flex-1">{item.label}</span>
              {showFlowBadge && (
                <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-sky-500/15 text-sky-600 text-[10px] font-semibold tabular-nums">
                  {activeFlowRunCount}
                </span>
              )}
            </NavLink>
          );
        })}
        {(devMode || advancedNavItems.length > 0) && (
          <>
            <button
              onClick={() => toggleMenu("dev")}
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
            {devMenuOpen && (!collapsed || mobileOpen) && [...advancedNavItems, ...(devMode ? devNavItems : [])].map((item) => {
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
                <button
                  onClick={async () => {
                    if (!isDirectMode()) {
                      try {
                        const config = loadConfig();
                        const api = createSidecarApi(getApiUrl(), () => config.sidecarToken);
                        await api.logout();
                      } catch { /* best-effort */ }
                    }
                    saveConfig({ ...defaultConfig });
                    gateway.disconnect();
                  }}
                  className="p-1.5 rounded-md text-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-accent transition-colors"
                >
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
        className="fixed left-0 z-50 h-14 px-4 flex items-center justify-center md:hidden"
        style={{ top: "env(safe-area-inset-top, 0px)" }}
      >
        <Menu className="w-6 h-6 text-muted-foreground" />
      </button>

      {mobileOpen && <div className="fixed inset-0 z-40 md:hidden cursor-pointer" onClick={() => setMobileOpen(false)} onTouchEnd={() => setMobileOpen(false)} />}

      <aside
        className={`fixed top-0 bottom-0 left-0 z-50 flex flex-col border-r border-sidebar-border w-[90vw] transition-[transform,box-shadow] duration-200 md:hidden ${
          mobileOpen ? "translate-x-0 shadow-[8px_0_24px_rgba(0,0,0,0.3)]" : "-translate-x-full shadow-none"
        }`}
        style={{ backgroundColor: "hsl(var(--sidebar-background))", paddingTop: "env(safe-area-inset-top, 0px)" }}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
      >
        {sidebarContent}
      </aside>


      {!overrideHidden && <aside
        className={`hidden md:flex flex-col bg-sidebar border-r border-sidebar-border h-screen sticky top-0 overflow-hidden relative transition-[width,border] duration-150 ${
          collapsed ? "w-16" : ""
        }`}
        style={!collapsed ? { width: sidebarWidth } : undefined}
      >
        {sidebarContent}
        {!collapsed && (
          <div
            onMouseDown={onDragStart}
            className="absolute right-0 top-0 bottom-0 w-1 cursor-col-resize hover:bg-primary/20 transition-colors z-20"
          />
        )}
      </aside>}
    </>
  );
}

/** Inline M button shown in the header when sidebar is fully hidden (wide preview). */
/** PanelLeft icon button shown in the header when sidebar is hidden (wide preview). */
export function SidebarRestoreButton() {
  const { overrideHidden, previewActive, requestShow } = useSidebarCollapse();
  if (!overrideHidden || !previewActive) return null;
  return (
    <button
      onClick={requestShow}
      className="flex items-center justify-center w-7 h-7 rounded-md hover:bg-accent transition-colors text-muted-foreground hover:text-foreground cursor-pointer shrink-0"
      title="Show sidebar"
    >
      <PanelLeft className="w-4 h-4" />
    </button>
  );
}
