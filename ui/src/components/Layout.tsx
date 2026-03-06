import { Search, ArrowLeft, SlidersHorizontal } from "lucide-react";
import { useMemo, useState, useEffect, useRef } from "react";
import { Outlet, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useAgentList, useSkillList } from "@/monitors/hooks";
import { useJobHealthCheck, useJobsApi, useHeaderStats, type SearchIndexerStatus } from "@/gateway/jobsApi";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import { useSession } from "@/contexts/SessionContext";
import FlowingRope from "./FlowingRope";
import OperatorInbox from "./OperatorInbox";
import { PluginBanner } from "./setup/PluginBanner";
import Sidebar from "./Sidebar";

const pageInfo: Record<string, { title: string; subtitle?: string }> = {
  "/": { title: "Search Everything" },
  "/activity": { title: "Messages", subtitle: "Operator inbox and history" },
  "/usage": { title: "Usage" },
  "/search": { title: "Search" },
  "/workspaces": { title: "Workspaces", subtitle: "Manage workspaces and cloud storage" },
  "/jobs": { title: "Jobs", subtitle: "Search and manage jobs" },
};

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`;
  return String(n);
}

export default function Layout() {
  const navigate = useNavigate();
  const location = useLocation();

  const agents = useAgentList();
  const skills = useSkillList();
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
    "/": { title: "Search Everything", subtitle: startSubtitle },
    "/agents": { title: "Agents", subtitle: `${agents.length} agent${agents.length !== 1 ? "s" : ""} configured` },
    "/skills": { title: "Skills", subtitle: `${skills.length} skill${skills.length !== 1 ? "s" : ""} configured` },
    "/usage": { title: "Usage", subtitle: usageSubtitle },
  };

  const { activeSession, chatActive, resetChat } = useSession();

  const info = location.pathname.startsWith("/agents/")
    ? { title: "Agent Detail" }
    : location.pathname.startsWith("/jobs/")
    ? { title: "Job Detail", subtitle: jobDetailSubtitle }
    : location.pathname.startsWith("/workspaces/")
    ? { title: "Workspace", subtitle: jobDetailSubtitle }
    : dynamicInfo[location.pathname] ?? pageInfo[location.pathname] ?? { title: "Page" };

  const showBackButton = location.pathname === "/" && (activeSession !== null || chatActive);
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

  const searchPlaceholder = isOnSearch
    ? "Search everything..."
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
    ? "Search everything..."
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
    <div className="flex h-screen bg-background overflow-hidden">
      <Sidebar />
      <div className="flex-1 flex flex-col min-w-0 relative">
        <header className="relative h-14 shrink-0 border-b border-border flex items-center px-6 pl-14 md:pl-6 gap-4 bg-card z-20">
          <div className="shrink-0 flex items-center gap-2">
            {showBackButton && (
              <button
                onClick={resetChat}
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
            <div>
              <span className="text-sm font-semibold text-foreground">{info.title}</span>
              {info.subtitle && <p className="text-xs text-muted-foreground leading-tight">{info.subtitle}</p>}
            </div>
          </div>
          {/* Centred search -- absolutely positioned so left/right items can't push it */}
          <div className="absolute left-1/2 -translate-x-1/2 w-full max-w-sm pointer-events-none">
            <div className="pointer-events-auto mx-auto">
              {/* Full input on md+, icon-only on mobile */}
              <div className={`hidden md:block relative rounded-xl ${isOnSearch ? "search-border-glow" : ""}`}>
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground z-[2]" />
                <input
                  ref={inputRef}
                  type="text"
                  value={isSearchActive ? headerQuery : ""}
                  onChange={(e) => handleHeaderSearchChange(e.target.value)}
                  onFocus={() => { if (!isSearchActive) navigate("/search"); }}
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
              <button
                onClick={() => navigate("/search")}
                className="md:hidden flex items-center justify-center w-8 h-8 rounded-lg hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
              >
                <Search className="w-4 h-4" />
              </button>
            </div>
          </div>
          <div className="flex-1" />
          <OperatorInbox />
          <div className="hidden md:flex items-center gap-4 text-sm">
            <div className="text-right cursor-pointer hover:opacity-80 transition-opacity" onClick={() => navigate("/jobs")}>
              <div className="text-[11px] text-muted-foreground uppercase tracking-wider">Tasks</div>
              <div className="font-semibold text-foreground">{stats.runsActive}</div>
            </div>
            <div className="text-right cursor-pointer hover:opacity-80 transition-opacity" onClick={() => navigate("/")}>
              <div className="text-[11px] text-muted-foreground uppercase tracking-wider">Sessions</div>
              <div className="font-semibold text-foreground">{stats.sessions.toLocaleString()}</div>
            </div>
            <div className="text-right cursor-pointer hover:opacity-80 transition-opacity" onClick={() => navigate("/usage")}>
              <div className="text-[11px] text-muted-foreground uppercase tracking-wider">Tokens</div>
              <div className="font-semibold text-foreground">{formatTokenCount(stats.tokensToday)}</div>
            </div>
          </div>
        </header>
        {location.pathname === "/" && (
          <div className="absolute bottom-0 left-0 right-0 pointer-events-none z-0" style={{ height: "200px" }}>
            <FlowingRope />
          </div>
        )}
        <main className="flex-1 min-h-0 relative z-10">
          <PluginBanner />
          <Outlet />
        </main>
      </div>
    </div>
  );
}
