import { Search, ArrowLeft, SlidersHorizontal, Pin, Check, X, Bot, Loader2 } from "lucide-react";
import { useMemo, useState, useEffect, useRef, useCallback, useContext } from "react";
import { Outlet, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useAgentList, usePinnedSessions, renameSession } from "@/monitors/hooks";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { formatAge, cleanTitle } from "@/components/SessionRow";
import { useJobHealthCheck, useJobsApi, useHeaderStats, useProviderUsage, useSessionUsage, type SearchIndexerStatus, type ProviderUsageSummary, type ProviderUsageSnapshot } from "@/gateway/jobsApi";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import { useSession } from "@/contexts/SessionContext";
import { GatewayContext } from "@/gateway/store";
import OperatorInbox from "./OperatorInbox";
import { NotesButton } from "./notes/NotesButton";
import { NewStickerCorner, STICKER_CORNER_ENABLED } from "./notes/NewStickerCorner";
import { PluginBanner } from "./setup/PluginBanner";
import Sidebar, { SidebarRestoreButton } from "./Sidebar";
import { SidebarCollapseProvider } from "@/contexts/SidebarCollapseContext";

const pageInfo: Record<string, { title: string; subtitle?: string }> = {
  "/": { title: "Search Chats" },
  "/activity": { title: "Messages", subtitle: "Operator inbox and history" },
  "/usage": { title: "Usage" },
  "/search": { title: "Search" }, // overridden by dynamic scope title below
  "/workspaces": { title: "Workspaces", subtitle: "Manage workspaces and cloud storage" },
  "/cron": { title: "Scheduled Jobs", subtitle: "Scheduled tasks and automations" },
  "/jobs": { title: "Jobs", subtitle: "Search and manage jobs" },
  "/manage/flows": { title: "Flows", subtitle: "Flow management" },
  "/manage/flows/library": { title: "Flows", subtitle: "Flow management" },
  "/manage/flows/runs": { title: "Flows", subtitle: "Flow management" },
  "/manage/flows/providers": { title: "Flows", subtitle: "Flow management" },
  "/manage/contacts": { title: "Contacts", subtitle: "Lists, contacts, and how to reach them" },
  "/manage/webhooks": { title: "Webhooks", subtitle: "Inbound HTTP endpoints across one-shot, flow triggers, and consumers" },
  "/manage/alerts": { title: "Alerts", subtitle: "Reply channels and routing" },
  "/manage/messaging": { title: "Messaging", subtitle: "Connected platforms and accounts" },
  "/backups": { title: "Backups", subtitle: "Export and restore platform state" },
  "/debug/sessions": { title: "Sessions", subtitle: "Session inspector" },
  "/debug/logs": { title: "System Logs", subtitle: "Gateway and plugin logs" },
  "/voice": { title: "Voice", subtitle: "Voice bot test harness" },
};

function formatResetTime(resetAt: number): string {
  const now = Date.now();
  const diffMs = resetAt - now;
  if (diffMs <= 0) return "Now";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `Resets in ${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `Resets in ${hours}h`;
  const days = Math.floor(hours / 24);
  return `Resets in ${days}d`;
}

/** Picks the highest usage % across all providers, preferring 5hr windows. */
function getMaxUsagePercent(providers: { windows: { label: string; usedPercent: number }[] }[]): number | null {
  let max5hr: number | null = null;
  let maxAny: number | null = null;
  for (const p of providers) {
    for (const w of p.windows) {
      const v = Math.round(Math.max(0, Math.min(100, w.usedPercent)));
      if (/5\s*h/i.test(w.label)) {
        if (max5hr === null || v > max5hr) max5hr = v;
      }
      if (maxAny === null || v > maxAny) maxAny = v;
    }
  }
  return max5hr ?? maxAny;
}

/** Short provider name for inline header display. */
function shortProviderName(displayName: string): string {
  // Remap legacy gateway labels
  if (displayName === "Codex") return "ChatGPT";
  // Strip trailing " API" or similar suffixes for brevity
  return displayName.replace(/\s+API$/i, "");
}

/**
 * Pick the 5-hour and weekly windows for the header summary.
 * Model-specific windows (e.g. "Sonnet 5hr") are skipped in favour of the
 * aggregate window whose label is just the time period.
 */
function pickHeaderWindows(windows: { label: string; usedPercent: number }[]): number[] {
  const clamp = (w: { usedPercent: number }) => Math.round(Math.max(0, Math.min(100, w.usedPercent)));
  // Prefer the shortest-named match (aggregate, not model-specific)
  const find = (re: RegExp) => {
    const matches = windows.filter((w) => re.test(w.label));
    if (matches.length === 0) return null;
    matches.sort((a, b) => a.label.length - b.label.length);
    return clamp(matches[0]);
  };
  const h5 = find(/5\s*h/i);
  const weekly = find(/week/i) ?? find(/dai?l/i);
  const result: number[] = [];
  if (h5 !== null) result.push(h5);
  if (weekly !== null) result.push(weekly);
  // Fallback: if neither matched, just take the first two windows
  if (result.length === 0) {
    for (const w of windows.slice(0, 2)) result.push(clamp(w));
  }
  return result;
}

/** Build per-provider percentage strings for the header. */
function getProviderUsageSummaries(
  providers: { displayName: string; windows: { label: string; usedPercent: number }[] }[],
): { name: string; percents: number[]; max: number }[] {
  return providers
    .filter((p) => p.windows.length > 0)
    .map((p) => {
      const percents = pickHeaderWindows(p.windows);
      return { name: shortProviderName(p.displayName), percents, max: Math.max(...percents) };
    });
}

function usageColor(percent: number): string {
  if (percent >= 85) return "text-red-500";
  if (percent >= 60) return "text-amber-500";
  return "text-foreground";
}

function usageBarColor(percent: number): string {
  if (percent >= 85) return "bg-red-500";
  if (percent >= 60) return "bg-amber-500";
  return "bg-blue-500";
}

// ---------------------------------------------------------------------------
// Header usage indicator -- shows instant local token counts, upgrades to
// provider rate-limit bars once usage.status resolves (lazy, with 10s timeout).
// ---------------------------------------------------------------------------

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(0)}k`;
  return String(tokens);
}

function HeaderUsageIndicator() {
  const { data: sessionUsage } = useSessionUsage(5);
  const { data: providerData } = useProviderUsage();
  const providers = providerData?.providers ?? [];
  const summaries = getProviderUsageSummaries(providers);

  // Once provider rate-limit data arrives, show the bars
  if (summaries.length > 0) {
    return (
      <div className="flex items-start gap-3">
        {summaries.map((s) => {
          const provider = providers.find((p) => shortProviderName(p.displayName) === s.name);
          return (
            <ProviderUsageDropdown
              key={s.name}
              name={s.name}
              percents={s.percents}
              max={s.max}
              provider={provider ?? null}
            />
          );
        })}
      </div>
    );
  }

  // Instant fallback: show local token counts from session index
  if (sessionUsage && sessionUsage.total.totalTokens > 0) {
    return (
      <div className="text-right">
        <div className="text-[11px] text-muted-foreground uppercase tracking-wider">5hr tokens</div>
        <div className="font-semibold text-foreground">{formatTokenCount(sessionUsage.total.totalTokens)}</div>
      </div>
    );
  }

  return (
    <div className="text-right">
      <div className="text-[11px] text-muted-foreground uppercase tracking-wider">Usage</div>
      <div className="font-semibold text-foreground">--</div>
    </div>
  );
}

function ProviderUsageDropdown({
  name,
  percents,
  max,
  provider,
}: {
  name: string;
  percents: number[];
  max: number;
  provider: ProviderUsageSnapshot | null;
}) {
  const [open, setOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLDivElement>(null);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (
        panelRef.current &&
        !panelRef.current.contains(e.target as Node) &&
        triggerRef.current &&
        !triggerRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [open]);

  return (
    <div className="relative" ref={triggerRef}>
      <div
        className="text-right cursor-pointer hover:opacity-80 transition-opacity select-none"
        onClick={() => setOpen((v) => !v)}
      >
        <div className="text-[11px] text-muted-foreground uppercase tracking-wider">{name}</div>
        <div className={`font-semibold ${usageColor(max)}`}>
          {percents.join("-")}
        </div>
      </div>

      {open && provider && (
        <div
          ref={panelRef}
          className="absolute top-full right-0 mt-2 w-72 bg-card border border-border rounded-xl shadow-lg z-50 overflow-hidden"
        >
          <ProviderUsagePanel provider={provider} />
        </div>
      )}
    </div>
  );
}

function ProviderUsagePanel({ provider }: { provider: ProviderUsageSnapshot }) {
  if (provider.error && provider.windows.length === 0) {
    return (
      <div className="px-3 py-3">
        <div className="text-[10px] uppercase tracking-wider text-muted-foreground/60 font-semibold mb-1">
          {provider.displayName}
        </div>
        <p className="text-xs text-muted-foreground">{provider.error}</p>
      </div>
    );
  }

  return (
    <div className="px-3 py-3 space-y-2">
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground/60 font-semibold mb-2">
        {provider.displayName}
      </div>
      {provider.windows.map((w, i) => {
        const clamped = Math.max(0, Math.min(100, Math.round(w.usedPercent)));
        return (
          <div key={`${w.label}-${i}`}>
            <div className="flex items-center justify-between mb-1">
              <span className="text-xs font-medium text-foreground">{w.label}</span>
              <span className="text-xs tabular-nums text-muted-foreground">{clamped}%</span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
              <div
                className={`h-full rounded-full transition-all ${usageBarColor(clamped)}`}
                style={{ width: `${clamped}%` }}
              />
            </div>
            {w.resetAt != null && w.resetAt > 0 && (
              <div className="text-[10px] text-muted-foreground/60 mt-0.5">{formatResetTime(w.resetAt)}</div>
            )}
          </div>
        );
      })}
    </div>
  );
}


export default function Layout() {
  const navigate = useNavigate();
  const location = useLocation();

  const agents = useAgentList();
  useJobHealthCheck();
  const jobsApi = useJobsApi();
  const agentIds = useMemo(() => agents.map((a) => a.id), [agents]);
  const { stats } = useHeaderStats(agentIds);
  const usageSubtitle = usePageSubtitle("/usage");
  const jobDetailSubtitle = usePageSubtitle(location.pathname);

  const [indexedCount, setIndexedCount] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    jobsApi.getSearchIndexerStatus().then((status: SearchIndexerStatus) => {
      if (!cancelled && status.ok && status.documents) {
        setIndexedCount(status.documents.total);
      }
    });
    return () => { cancelled = true; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const startSubtitle = indexedCount !== null
    ? `${indexedCount.toLocaleString()} indexed item${indexedCount !== 1 ? "s" : ""}`
    : undefined;

  const dynamicInfo: Record<string, { title: string; subtitle?: string }> = {
    "/": { title: "Search Chats", subtitle: startSubtitle },
    "/agents": { title: "Agents", subtitle: `${agents.length} agent${agents.length !== 1 ? "s" : ""} configured` },
    "/skills": { title: "Skills" },
    "/usage": { title: "Usage", subtitle: usageSubtitle },
  };

  const { activeSession, chatActive, resetChat, chatTitle, setChatTitle } = useSession();
  const gw = useContext(GatewayContext);
  const { pins, pin, unpin } = usePinnedSessions();
  const pinnedKeys = useMemo(() => new Set(pins.map((p) => p.sessionKey)), [pins]);

  // Fetch title + metadata from session_index whenever the active session changes.
  const [chatDate, setChatDate] = useState<string | null>(null);
  const fetchSessionMeta = useCallback(() => {
    if (!activeSession?.key) { setChatDate(null); return; }
    gw.request("session_index.get", { sessionKey: activeSession.key }).then((res) => {
      if (res.ok && res.payload) {
        const row = (res.payload as { session?: { title?: string; pinLabel?: string; updatedAt?: string; lastTextAt?: string; createdAt?: string } }).session;
        if (row) {
          const rawTitle = row.title || row.pinLabel;
          const title = rawTitle ? cleanTitle(rawTitle) : null;
          if (title) setChatTitle(title);
          // Prefer lastTextAt (actual message time) over updatedAt (bumped by any metadata write)
          setChatDate(row.lastTextAt || row.createdAt || null);
        }
      }
    }).catch(() => {});
  }, [activeSession?.key, gw, setChatTitle]);

  useEffect(() => { fetchSessionMeta(); }, [fetchSessionMeta]);

  // Refresh title when session_index emits an update (rename, auto-title, pin label change).
  useOrchestrationEvents(useCallback((event) => {
    if (event.type === "session_index.updated") fetchSessionMeta();
  }, [fetchSessionMeta]));

  const isChatRoute = location.pathname === "/" || location.pathname.startsWith("/chat/");

  // Pin spinner state -- stays true until pinnedKeys actually changes
  const [pinBusy, setPinBusy] = useState(false);
  const pinBusyRef = useRef(false);
  useEffect(() => {
    if (pinBusyRef.current) {
      pinBusyRef.current = false;
      setPinBusy(false);
    }
  }, [pinnedKeys]);

  // Inline rename state for chat header
  const [renamingChat, setRenamingChat] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameCancelledRef = useRef(false);

  const startRenameChat = useCallback(() => {
    renameCancelledRef.current = false;
    setRenameValue(chatTitle || "");
    setRenamingChat(true);
    setTimeout(() => renameInputRef.current?.focus(), 50);
  }, [chatTitle]);

  const confirmRenameChat = useCallback(() => {
    const trimmed = renameValue.trim();
    if (trimmed && activeSession) {
      setChatTitle(trimmed);
      void renameSession(gw, activeSession.key, trimmed);
    }
    setRenamingChat(false);
  }, [renameValue, activeSession, gw, setChatTitle]);

  const cancelRenameChat = useCallback(() => {
    renameCancelledRef.current = true;
    setRenamingChat(false);
  }, []);

  const handleRenameBlur = useCallback(() => {
    if (!renameCancelledRef.current) {
      confirmRenameChat();
    }
  }, [confirmRenameChat]);

  const searchScopeTitles: Record<string, string> = {
    agents: "Search Agents",
    jobs: "Search Jobs",
    tasks: "Search Tasks",
    sessions: "Search Chats",
    files: "Search Files",
  };
  const searchScope = new URLSearchParams(location.search).get("scope") ?? "";
  const searchTitle = searchScopeTitles[searchScope] ?? "Search";

  const info = location.pathname.startsWith("/agents/")
    ? { title: "Agent Detail" }
    : location.pathname.startsWith("/jobs/")
    ? { title: "Job Detail", subtitle: jobDetailSubtitle }
    : location.pathname.startsWith("/workspaces/")
    ? { title: "Workspace", subtitle: jobDetailSubtitle }
    : location.pathname.startsWith("/chat/")
    ? { title: "Chat" }
    : location.pathname === "/search"
    ? { title: searchTitle }
    : location.pathname.startsWith("/settings")
    ? { title: "Settings", subtitle: "Gateway and platform configuration" }
    : dynamicInfo[location.pathname] ?? pageInfo[location.pathname] ?? { title: "Page" };

  const showBackButton = isChatRoute && (activeSession !== null || chatActive);
  const showJobsBackButton = location.pathname.startsWith("/jobs/");
  const showAgentsBackButton = location.pathname.startsWith("/agents/");
  const showWorkspacesBackButton = location.pathname.startsWith("/workspaces/");

  // Contextual search -- placeholder depends on current page
  const isOnSearch = location.pathname === "/search";
  const path = location.pathname;

  // Pages where the header search filters in-place (no navigate to /search)
  const isFilterablePage =
    path === "/jobs" || path === "/agents" || path === "/skills" || path === "/activity"
    || path === "/workspaces" || path.startsWith("/workspaces/");

  const searchScopePlaceholders: Record<string, string> = {
    agents: "Search agents...",
    jobs: "Search jobs...",
    sessions: "Search chats...",
    messages: "Search messages...",
    files: "Search files...",
  };
  const searchPlaceholder = isOnSearch
    ? (searchScopePlaceholders[searchScope] ?? "Search everything...")
    : path.startsWith("/jobs")
    ? "Search jobs and tasks..."
    : path.startsWith("/agents")
    ? "Search agents..."
    : path === "/activity"
    ? "Search messages..."
    : path === "/skills"
    ? "Search skills..."
    : path.startsWith("/workspaces/")
    ? "Search files... (* and ? wildcards)"
    : path === "/workspaces"
    ? "Search workspaces..."
    : path === "/usage"
    ? "Search usage..."
    : path === "/"
    ? "Search chats..."
    : "Search...";

  // Shared header search context -- pages read this for live filtering
  const headerSearch = useHeaderSearch();

  // When on /search, sync the header input with ?q= in the URL
  const [searchParams, setSearchParams] = useSearchParams();
  const [headerQuery, setHeaderQuery] = useState(searchParams.get("q") ?? "");
  const inputRef = useRef<HTMLInputElement>(null);

  // Keep headerQuery in sync when URL changes or page changes
  useEffect(() => {
    if (isOnSearch) {
      setHeaderQuery(searchParams.get("q") ?? "");
    } else if (isFilterablePage) {
      // Keep the local input value from headerSearch context
      setHeaderQuery(headerSearch.query);
    } else {
      setHeaderQuery("");
    }
  }, [isOnSearch, isFilterablePage, searchParams, headerSearch.query]);

  // Clear the shared search context when navigating away from a filterable page
  const prevPathRef = useRef(path);
  useEffect(() => {
    const prevPath = prevPathRef.current;
    prevPathRef.current = path;
    const wasFilterable =
      prevPath === "/jobs" || prevPath === "/agents" || prevPath === "/skills" || prevPath === "/activity"
      || prevPath === "/workspaces" || prevPath.startsWith("/workspaces/");
    if (wasFilterable && prevPath !== path) {
      headerSearch.setQuery("");
    }
  }, [path, headerSearch]);

  // Auto-focus the header input when navigating to /search or a filterable page
  useEffect(() => {
    if (isOnSearch) inputRef.current?.focus();
  }, [isOnSearch]);

  const isSearchActive = isOnSearch || isFilterablePage;

  const handleHeaderSearchChange = (value: string) => {
    setHeaderQuery(value);
    if (isOnSearch) {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set("q", value); else next.delete("q");
        return next;
      }, { replace: true });
    }
    if (isFilterablePage) {
      headerSearch.setQuery(value);
    }
  };

  return (
    <SidebarCollapseProvider>
    <div className="flex bg-background overflow-hidden" style={{ height: "calc(100dvh - var(--debug-panel-h, 0px))", marginTop: "var(--debug-panel-h, 0px)" }}>
      <Sidebar />
      <div className="flex-1 flex flex-col min-w-0 relative">
        <header className="relative h-14 shrink-0 border-b border-border flex items-center px-6 pl-14 md:pl-6 gap-4 bg-card z-20">
          <div className="shrink-0 flex items-center gap-2">
            <SidebarRestoreButton />
            {showBackButton && (
              <button
                onClick={() => { resetChat(); if (location.pathname !== "/") navigate("/"); }}
                className="flex items-center justify-center w-7 h-7 rounded-md hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
                title="New chat"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
            )}
            {showJobsBackButton && (
              <button
                onClick={() => navigate("/jobs")}
                className="flex items-center justify-center w-7 h-7 rounded-md hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
                title="Back to Jobs"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
            )}
            {showAgentsBackButton && (
              <button
                onClick={() => navigate("/agents")}
                className="flex items-center justify-center w-7 h-7 rounded-md hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
                title="Back to Agents"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
            )}
            {showWorkspacesBackButton && (
              <button
                onClick={() => navigate("/workspaces")}
                className="flex items-center justify-center w-7 h-7 rounded-md hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
                title="Back to Workspaces"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
            )}
            <div className="flex items-center gap-2 min-w-0">
              {isChatRoute && chatTitle && !renamingChat ? (
                <>
                  {activeSession && (
                    <button
                      disabled={pinBusy}
                      onClick={() => {
                        const key = activeSession.key;
                        setPinBusy(true);
                        pinBusyRef.current = true;
                        void (pinnedKeys.has(key) ? unpin(key) : pin(key, chatTitle));
                      }}
                      className={`flex items-center justify-center w-7 h-7 rounded hover:bg-accent transition-colors shrink-0 ${
                        pinBusy ? "opacity-60" : pinnedKeys.has(activeSession.key) ? "text-primary" : "text-muted-foreground hover:text-foreground"
                      }`}
                      title={pinnedKeys.has(activeSession.key) ? "Unpin" : "Pin"}
                    >
                      {pinBusy
                        ? <Loader2 className="w-4 h-4 animate-spin" />
                        : <Pin className={`w-4 h-4 ${pinnedKeys.has(activeSession.key) ? "fill-current" : ""}`} />
                      }
                    </button>
                  )}
                  <div className="min-w-0">
                    <button
                      onClick={startRenameChat}
                      className="text-sm font-semibold text-foreground truncate max-w-[200px] hover:text-primary transition-colors leading-tight"
                      title="Click to rename"
                    >
                      {chatTitle}
                    </button>
                    {chatDate && (
                      <p className="text-[11px] text-muted-foreground leading-tight">
                        {formatAge(Date.now() - new Date(chatDate).getTime())}
                      </p>
                    )}
                  </div>
                </>
              ) : isChatRoute && renamingChat ? (
                <div className="flex items-center gap-1">
                  <input
                    ref={renameInputRef}
                    value={renameValue}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") { e.preventDefault(); confirmRenameChat(); }
                      else if (e.key === "Escape") cancelRenameChat();
                    }}
                    onBlur={handleRenameBlur}
                    className="text-sm font-semibold bg-muted rounded px-2 py-0.5 text-foreground outline-none focus:ring-1 focus:ring-ring max-w-[200px]"
                    maxLength={64}
                  />
                  <button
                    onMouseDown={(e) => { e.preventDefault(); confirmRenameChat(); }}
                    className="text-primary hover:text-primary/80"
                  >
                    <Check className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onMouseDown={(e) => { e.preventDefault(); cancelRenameChat(); }}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ) : isOnSearch ? (
                /* Mobile: inline search input replaces title; Desktop: title hidden, centred input used */
                <>
                  <div className="lg:hidden flex-1 min-w-0">
                    <div className="relative rounded-xl">
                      <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                      <input
                        ref={inputRef}
                        type="search"
                        enterKeyHint="search"
                        value={headerQuery}
                        onChange={(e) => handleHeaderSearchChange(e.target.value)}
                        onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
                        placeholder={searchPlaceholder}
                        className="w-full h-9 rounded-xl pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground bg-muted outline-none"
                        autoFocus
                      />
                    </div>
                  </div>
                  <span className="hidden lg:inline text-sm font-semibold text-foreground">{info.title}</span>
                </>
              ) : (
                <div>
                  <span className="text-sm font-semibold text-foreground">{info.title}</span>
                  {info.subtitle && <p className="text-xs text-muted-foreground leading-tight">{info.subtitle}</p>}
                </div>
              )}
            </div>
          </div>
          {/* Centred search -- absolutely positioned so left/right items can't push it */}
          <div className="absolute left-1/2 -translate-x-1/2 w-full max-w-sm pointer-events-none">
            <div className="pointer-events-auto mx-auto">
              {/* Full input on lg+, hidden below */}
              <div className={`hidden lg:block relative rounded-xl ${isOnSearch ? "search-border-glow" : ""}`}>
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground z-[2]" />
                <input
                  type="text"
                  value={isSearchActive ? headerQuery : ""}
                  onChange={(e) => handleHeaderSearchChange(e.target.value)}
                  onFocus={() => { if (!isSearchActive) navigate(isChatRoute ? "/search?scope=sessions" : "/search"); }}
                  placeholder={searchPlaceholder}
                  className={`relative z-[1] w-full h-10 rounded-xl pl-9 pr-9 text-sm text-foreground placeholder:text-muted-foreground outline-none ${isOnSearch ? "bg-transparent cursor-text" : isFilterablePage ? "bg-muted cursor-text" : "bg-muted cursor-pointer"}`}
                  readOnly={!isSearchActive}
                />
                <button
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors z-[2]"
                  title="Search everything"
                  onClick={() => navigate("/search")}
                >
                  <SlidersHorizontal className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>
          <div className="flex-1" />
          <button
            onClick={() => navigate("/search")}
            className={`lg:hidden flex items-center justify-center w-8 h-8 rounded-lg hover:bg-accent transition-colors text-muted-foreground hover:text-foreground ${isOnSearch ? "hidden" : ""}`}
          >
            <Search className="w-4 h-4" />
          </button>
          <NotesButton />
          <OperatorInbox />
          <div className="hidden md:flex items-center gap-4 text-sm">
            <div className="text-right cursor-pointer hover:opacity-80 transition-opacity" onClick={() => navigate("/jobs")}>
              <div className="text-[11px] text-muted-foreground uppercase tracking-wider">Tasks</div>
              <div className="font-semibold text-foreground">{stats.runsActive}</div>
            </div>
            <HeaderUsageIndicator />
          </div>
        </header>
        {isOnSearch && (
          <div className="shrink-0 border-b border-border bg-card z-20 flex justify-center px-6 py-2 overflow-x-auto scrollbar-none">
            <div className="flex gap-1.5 shrink-0">
              {(
                [
                  { key: "", label: "All" },
                  { key: "agents", label: "Agents" },
                  { key: "jobs", label: "Jobs" },
                  { key: "sessions", label: "Chats" },
                  { key: "files", label: "Files" },
                ] as const
              ).map((s) => {
                const isActive = searchScope === s.key;
                return (
                  <button
                    key={s.key}
                    onClick={() => {
                      const next = new URLSearchParams(location.search);
                      if (s.key) next.set("scope", s.key); else next.delete("scope");
                      navigate(`/search?${next.toString()}`, { replace: true });
                    }}
                    className={`px-3 py-1 text-xs font-medium rounded-full transition-colors ${
                      isActive
                        ? "bg-foreground text-background"
                        : "bg-muted text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {s.label}
                  </button>
                );
              })}
            </div>
            {searchScope === "sessions" && agents.length > 0 && (
              <div className="ml-3 flex items-center gap-1.5 rounded-full bg-foreground px-1 py-0.5">
                <Bot className="w-3 h-3 text-background ml-1.5" />
                <select
                  value={new URLSearchParams(location.search).get("agent") ?? ""}
                  onChange={(e) => {
                    const next = new URLSearchParams(location.search);
                    next.set("agent", e.target.value);
                    navigate(`/search?${next.toString()}`, { replace: true });
                  }}
                  className="px-1 py-0.5 text-xs font-medium rounded-full bg-transparent text-background border-none outline-none cursor-pointer"
                >
                  <option value="">All agents</option>
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>{a.name || a.id}</option>
                  ))}
                </select>
              </div>
            )}
          </div>
        )}
        <main className="flex-1 min-h-0 min-w-0 overflow-hidden relative z-10">
          <PluginBanner />
          <Outlet />
          {/* Notes corner peek lives inside <main> so its overflow-hidden
              clips the off-content portion of the sticker, making it look
              like the page corner is tucked behind the sidebar. */}
          {STICKER_CORNER_ENABLED && <NewStickerCorner />}
        </main>
      </div>
    </div>
    </SidebarCollapseProvider>
  );
}
