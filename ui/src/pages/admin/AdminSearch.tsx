import { useCallback, useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Loader2 } from "lucide-react";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { Search as SearchIcon } from "lucide-react";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { useGatewayStatus } from "@/gateway/hooks";
import {
  useJobsApi,
  type SearchIndexerReindexResult,
  type SearchIndexerStatus,
  type SessionIndexReindexResult,
  type SessionIndexStats,
} from "@/gateway/jobsApi";
import {
  Metric,
  RunMetric,
  SessionsByAgent,
  StatusPill,
  describeRun,
  formatDateTime,
} from "@/components/settings/section-parts";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinitions } from "@/site-assist/SiteAssistContext";

/**
 * Admin > Search Index.
 *
 * Three routed tabs rather than one long scroll of stacked cards: the session
 * cache that feeds the sidebar, the full-text index that `context_search`
 * queries, and the indexing run history. Each is its own URL, so a deep link
 * opens the view it names and Back walks between them.
 */
const TABS = [
  { key: "session", label: "Session", path: "/admin/search" },
  { key: "index", label: "Search", path: "/admin/search/index" },
  { key: "runs", label: "Recent runs", path: "/admin/search/runs" },
] as const;

type SearchTab = (typeof TABS)[number]["key"];

export function searchTabForPath(pathname: string): SearchTab {
  const segment = pathname.replace(/^\/admin\/search\/?/, "").split("/").filter(Boolean)[0];
  return TABS.find((tab) => tab.key === segment)?.key ?? "session";
}

const ASSIST_DEFS = [
  defineAssist({
    id: "admin-search-session",
    title: "Session Index",
    coverage: {
      level: "info",
      notes: "Rebuild is an operator button; no write actions are wired here.",
    },
    summary:
      "Admin > Search Index > Session: the cache that powers the sidebar's chat list -- totals, " +
      "per-agent counts, token totals, and a rebuild that refreshes counts and previews without " +
      "changing chat titles.",
    panel: { autoOpen: true, title: "Session Index", placeholder: "Ask about the session index…" },
  }),
  defineAssist({
    id: "admin-search-index",
    title: "Search Index",
    coverage: {
      level: "info",
      notes:
        "Read-only diagnostics plus a heavy operator-triggered Full Resync. To actually search, " +
        "use the context_search tool rather than this page.",
    },
    summary:
      "Admin > Search Index > Search: health of the full-text index that powers context_search over " +
      "chats, sessions, workspace files and documents -- reachability, document counts by type, the " +
      "latest run, and Full Resync.",
    context:
      "The index described here is what the context_search tool queries, so answer find/search " +
      "questions by running context_search, not by reading this page.",
    panel: { autoOpen: true, title: "Search Index", placeholder: "Ask about the search index…" },
  }),
  defineAssist({
    id: "admin-search-runs",
    title: "Recent runs",
    coverage: { level: "info", notes: "Read-only history." },
    summary:
      "Admin > Search Index > Recent runs: the latest 20 indexing runs with their outcome, counts " +
      "and any recorded error.",
    panel: { autoOpen: true, title: "Recent runs", placeholder: "Ask about indexing runs…" },
  }),
] as const;

export default function AdminSearch() {
  const { pathname } = useLocation();
  const tab = searchTabForPath(pathname);
  useAssistDefinitions(ASSIST_DEFS, `admin-search-${tab}`, "tab");

  const jobsApi = useJobsApi();
  const { status } = useGatewayStatus();

  const [searchStatus, setSearchStatus] = useState<SearchIndexerStatus | null>(null);
  const [searchStatusLoading, setSearchStatusLoading] = useState(false);
  const [reindexing, setReindexing] = useState(false);
  const [reindexResult, setReindexResult] = useState<SearchIndexerReindexResult | null>(null);
  const [sessionIndexStats, setSessionIndexStats] = useState<SessionIndexStats | null>(null);
  const [sessionIndexLoading, setSessionIndexLoading] = useState(false);
  const [sessionReindexing, setSessionReindexing] = useState(false);
  const [sessionReindexResult, setSessionReindexResult] = useState<SessionIndexReindexResult | null>(null);

  const loadSearchStatus = useCallback(async () => {
    setSearchStatusLoading(true);
    try {
      setSearchStatus(await jobsApi.getSearchIndexerStatus());
    } finally {
      setSearchStatusLoading(false);
    }
  }, [jobsApi]);

  const loadSessionIndexStats = useCallback(async () => {
    setSessionIndexLoading(true);
    try {
      setSessionIndexStats(await jobsApi.getSessionIndexStats());
    } finally {
      setSessionIndexLoading(false);
    }
  }, [jobsApi]);

  useEffect(() => {
    if (status !== "connected") return;
    void loadSearchStatus();
    void loadSessionIndexStats();
  }, [status, loadSearchStatus, loadSessionIndexStats]);

  async function handleFullReindex() {
    setReindexing(true);
    setReindexResult(null);
    try {
      const result = await jobsApi.reindexSearchFull();
      setReindexResult(result);
      setSearchStatus(await jobsApi.getSearchIndexerStatus());
      if (result.ok && result.accepted) {
        window.setTimeout(() => { void loadSearchStatus(); }, 1_500);
      }
    } finally {
      setReindexing(false);
    }
  }

  async function handleSessionReindex() {
    setSessionReindexing(true);
    setSessionReindexResult(null);
    try {
      const result = await jobsApi.reindexSessions();
      setSessionReindexResult(result);
      if (result.stats) setSessionIndexStats(result.stats);
      else await loadSessionIndexStats();
    } finally {
      setSessionReindexing(false);
    }
  }

  function describeFullReindexResult(result: SearchIndexerReindexResult): string {
    if (!result.ok) return `Full reindex failed: ${result.error ?? "unknown error"}`;
    if (result.accepted) {
      return result.alreadyRunning
        ? `Full reindex already running. Run ${result.runId ?? "unknown"} is still in progress.`
        : `Full reindex queued. Run ${result.runId ?? "unknown"} is now running in the background.`;
    }
    if (result.skipped) return `Full reindex completed. Run ${result.runId ?? "unknown"} found no changes.`;
    return `Full reindex completed. Run ${result.runId ?? "unknown"} indexed ${result.indexed ?? 0} documents and deleted ${result.deleted ?? 0}.`;
  }

  const latestRun = searchStatus?.runs?.latest;
  const documentsByType = Object.entries(searchStatus?.documents?.byType ?? {});
  const recentRuns = searchStatus?.runs?.recent ?? [];

  const tabStatus: { tone: "ok" | "warn" | "bad" | "unknown"; label: string } =
    tab === "session"
      ? sessionIndexLoading
        ? { tone: "unknown", label: "Loading…" }
        : sessionIndexStats
          ? { tone: "ok", label: `${sessionIndexStats.total} sessions` }
          : { tone: "unknown", label: "Unknown" }
      : searchStatusLoading
        ? { tone: "unknown", label: "Checking…" }
        : !searchStatus
          ? { tone: "unknown", label: "Unknown" }
          : !searchStatus.configured
            ? { tone: "warn", label: "Not configured" }
            : searchStatus.ok
              ? { tone: "ok", label: "Healthy" }
              : { tone: "bad", label: "Unavailable" };

  const TAB_DESCRIPTIONS: Record<SearchTab, string> = {
    session: "The cache behind the sidebar's chat list. Kept current as you chat; rebuild only if the sidebar drifts, which refreshes counts and previews without changing chat titles.",
    index: "The full-text index the context_search tool queries over chats, sessions, workspace files and documents. Check it is reachable, and resync it if it needs rebuilding.",
    runs: "The latest 20 indexing runs are kept automatically.",
  };

  const stickyHeader = (
    <ResponsiveTabHeader>
      {TABS.map(({ key, label, path }) => (
        <ResponsiveTab key={key} asChild active={tab === key}>
          <Link to={path} aria-current={tab === key ? "page" : undefined}>{label}</Link>
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  );

  return (
    <PageShell
      stickyHeader={stickyHeader}
      fullBleedHeader
      pageHeader={(
        <PageHeader
          icon={SearchIcon}
          title="Search Index"
          description={TAB_DESCRIPTIONS[tab]}
          actions={(
            <div className="flex items-center gap-2">
              <StatusPill tone={tabStatus.tone} label={tabStatus.label} />
              {tab === "index" && searchStatus?.version ? (
                <span className="font-mono text-xs text-muted-foreground">v{searchStatus.version}</span>
              ) : null}
            </div>
          )}
        />
      )}
    >
      {/* Title and description sit BELOW the tabs, and the body has no card
          wrapper: the page is the container, so a card here would be a
          container inside a container. */}
      <div className="space-y-5" data-assist-surface={`Admin › Search Index › ${TABS.find((t) => t.key === tab)?.label}`}>
        {tab === "session" ? (
          <>


            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <RunMetric label="Total" value={sessionIndexStats?.total ?? 0} />
              <RunMetric label="Active" value={sessionIndexStats?.active ?? 0} />
              <RunMetric label="Pinned" value={sessionIndexStats?.pinned ?? 0} />
              <RunMetric label="Deleted" value={sessionIndexStats?.deleted ?? 0} />
            </div>

            {(sessionIndexStats?.totalTokens ?? 0) > 0 && (
              <div className="grid grid-cols-3 gap-3">
                <RunMetric label="Input Tokens" value={sessionIndexStats?.totalInputTokens ?? 0} />
                <RunMetric label="Output Tokens" value={sessionIndexStats?.totalOutputTokens ?? 0} />
                <RunMetric label="Total Tokens" value={sessionIndexStats?.totalTokens ?? 0} />
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Metric label="Oldest Session" value={formatDateTime(sessionIndexStats?.oldestAt ?? undefined)} tone="muted" />
              <Metric label="Latest Activity" value={formatDateTime(sessionIndexStats?.newestAt ?? undefined)} tone="muted" />
            </div>

            {sessionIndexStats && Object.keys(sessionIndexStats.byAgent).length > 0 && (
              <SessionsByAgent byAgent={sessionIndexStats.byAgent} />
            )}

            <div className="flex items-center gap-3 pt-1">
              <button
                onClick={() => void loadSessionIndexStats()}
                disabled={sessionIndexLoading}
                className="px-4 py-2 rounded-lg border border-border text-sm font-medium hover:bg-accent transition-colors disabled:opacity-50 flex items-center gap-2"
              >
                {sessionIndexLoading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Refresh
              </button>
              <button
                onClick={() => void handleSessionReindex()}
                disabled={sessionReindexing}
                className="px-4 py-2 rounded-full bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50 flex items-center gap-2"
              >
                {sessionReindexing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Rebuild Sidebar Cache
              </button>
            </div>

            {sessionReindexResult && (
              <div className={`rounded-lg border px-3 py-2 text-sm ${sessionReindexResult.ok ? "border-border text-foreground" : "border-destructive/40 text-destructive"}`}>
                {sessionReindexResult.ok
                  ? `Rebuilt ${sessionReindexResult.processed ?? 0} sidebar rows (${sessionReindexResult.created ?? 0} new, ${sessionReindexResult.updated ?? 0} refreshed).`
                  : `Rebuild failed: ${sessionReindexResult.error ?? "unknown error"}`}
              </div>
            )}
          </>
        ) : null}

        {tab === "index" ? (
          <>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <Metric label="Configured" value={searchStatus ? (searchStatus.configured ? "Yes" : "No") : "Unknown"} />
              <Metric label="Indexed Documents" value={searchStatus?.documents?.total ?? 0} />
              <Metric label="Meili Documents" value={searchStatus?.documents?.meiliNumberOfDocuments ?? 0} />
              <Metric label="Successful Runs" value={searchStatus?.runs?.successful ?? 0} />
              <Metric label="Failed Runs" value={searchStatus?.runs?.failed ?? 0} tone={(searchStatus?.runs?.failed ?? 0) > 0 ? "danger" : "default"} />
              {searchStatus?.watchers ? (
                <Metric label="File Watchers" value={`${searchStatus.watchers.watcherCount} roots, ${searchStatus.watchers.workspaceCount} workspaces`} />
              ) : null}
              <Metric label="Index Name" value={searchStatus?.indexName || "Unknown"} tone="mono" />
              <Metric label="Last Indexed" value={formatDateTime(searchStatus?.documents?.lastIndexedAt)} tone="muted" />
              <Metric label="Last Finished Run" value={formatDateTime(searchStatus?.runs?.lastFinishedAt)} tone="muted" />
              <Metric
                label="Indexer URL"
                value={searchStatus?.url || "Not configured in plugin runtime"}
                tone={searchStatus?.url ? "mono" : "muted"}
                fullWidth
              />
            </div>

            {latestRun ? (
              <div className="space-y-2">
                <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Latest Run</div>
                <div className="rounded-xl border border-border bg-muted/30 p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusPill
                      tone={latestRun.status === "done" ? "ok" : latestRun.status === "failed" ? "bad" : "unknown"}
                      label={latestRun.status === "done" ? "Completed" : latestRun.status === "failed" ? "Failed" : latestRun.status ?? "Run"}
                    />
                    <span className="text-sm font-medium text-foreground">{describeRun(latestRun)}</span>
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
                    <RunMetric label="Processed" value={latestRun.processedCount ?? 0} />
                    <RunMetric label="Updated" value={latestRun.upsertedCount ?? 0} />
                    <RunMetric label="Deleted" value={latestRun.deletedCount ?? 0} />
                    <RunMetric label="Errors" value={latestRun.errorCount ?? 0} />
                  </div>
                  <div className="mt-3 text-xs text-muted-foreground">
                    {`${formatDateTime(latestRun.startedAt)} → ${formatDateTime(latestRun.finishedAt)}`}
                  </div>
                  {latestRun.errorText ? (
                    <div className="mt-2 rounded-lg border border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                      {latestRun.errorText}
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}

            {documentsByType.length > 0 ? (
              <div className="space-y-2">
                <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Documents By Type</div>
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2">
                  {documentsByType.map(([type, count]) => (
                    <div key={type} className="rounded-lg border border-border bg-card px-3 py-2">
                      <div className="text-xs text-muted-foreground truncate">{type}</div>
                      <div className="text-sm font-medium text-foreground">{count}</div>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {searchStatus?.error ? (
              <div className="rounded-lg border border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive break-all">
                <span className="font-semibold">Last error: </span>{searchStatus.error}
              </div>
            ) : null}

            <div className="flex items-center gap-3 pt-1">
              <button
                onClick={() => void loadSearchStatus()}
                disabled={searchStatusLoading}
                className="px-4 py-2 rounded-lg border border-border text-sm font-medium hover:bg-accent transition-colors disabled:opacity-50 flex items-center gap-2"
              >
                {searchStatusLoading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Refresh Status
              </button>

              <button
                onClick={() => void handleFullReindex()}
                disabled={reindexing || !searchStatus?.configured}
                className="px-4 py-2 rounded-full bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50 flex items-center gap-2"
              >
                {reindexing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Full Resync
              </button>
            </div>

            {reindexResult ? (
              <div className={`rounded-lg border px-3 py-2 text-sm ${reindexResult.ok ? "border-border text-foreground" : "border-destructive/40 text-destructive"}`}>
                {describeFullReindexResult(reindexResult)}
              </div>
            ) : null}
          </>
        ) : null}

        {tab === "runs" ? (
          recentRuns.length > 0 ? (
            <>
              <div className="space-y-2">

                <div className="space-y-2">
                  {recentRuns.map((run) => (
                    <div key={run.id ?? `${run.startedAt}-${run.status}`} className="rounded-xl border border-border bg-card/60 px-4 py-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${run.status === "done" ? "bg-success/15 text-success" : run.status === "failed" ? "bg-destructive/10 text-destructive" : "bg-muted text-muted-foreground"}`}>
                          {run.status === "done" ? "Completed" : run.status === "failed" ? "Failed" : run.status ?? "Run"}
                        </span>
                        <span className="text-sm font-medium text-foreground">{describeRun(run)}</span>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                        <span>{`Processed ${run.processedCount ?? 0}`}</span>
                        <span>{`Updated ${run.upsertedCount ?? 0}`}</span>
                        <span>{`Deleted ${run.deletedCount ?? 0}`}</span>
                        <span>{`Errors ${run.errorCount ?? 0}`}</span>
                      </div>
                      <div className="mt-1 text-xs text-muted-foreground">
                        {`${formatDateTime(run.startedAt)} -> ${formatDateTime(run.finishedAt)}`}
                      </div>
                      {run.errorText ? (
                        <div className="mt-2 rounded-lg border border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                          {run.errorText}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
            </>
          ) : (
            <>
              <p className="text-sm text-muted-foreground">No indexing runs recorded yet.</p>
            </>
          )
        ) : null}
      </div>
    </PageShell>
  );
}
