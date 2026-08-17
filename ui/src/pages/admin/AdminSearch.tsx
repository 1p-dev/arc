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
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import SearchIndexPanel from "./search/SearchIndexPanel";
import { indexHealth, pollIntervalFor } from "./search/index-health";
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
    skills: ["ui-search-index"],
    panel: { autoOpen: true, title: "Session Index", placeholder: "Ask about the session index…" },
  }),
  defineAssist({
    id: "admin-search-index",
    title: "Search Index",
    coverage: {
      level: "info",
      notes:
        "Read-only diagnostics plus a heavy operator-triggered rebuild. The live figures come from " +
        "the page's own polling while it is open, so quote them from the operator's screen rather " +
        "than assuming you can read them elsewhere. To actually search, use the context_search tool.",
    },
    summary:
      "Admin > Search Index > Search: health of the full-text index that powers context_search over " +
      "chats, sessions, workspace files and documents. It leads with what the index is doing right " +
      "now -- and while a run works, its processed, updated, removed and error counts climb live, " +
      "with the time since the run last reported progress. A run is alive or wedged by how old that " +
      "progress report is, never by how long it has been running: a full rebuild here legitimately " +
      "takes several minutes. Then what is searchable by type, the Rebuild everything action, and " +
      "the service details (runs, watchers, index name, version, address).",
    context:
      "The index described here is what the context_search tool queries, so answer find/search " +
      "questions by running context_search, not by reading this page.",
    skills: ["ui-search-index"],
    panel: { autoOpen: true, title: "Search Index", placeholder: "Ask about the search index…" },
  }),
  defineAssist({
    id: "admin-search-runs",
    title: "Recent runs",
    coverage: { level: "info", notes: "Read-only history." },
    summary:
      "Admin > Search Index > Recent runs: the latest 20 indexing runs with their outcome, counts " +
      "and any recorded error.",
    skills: ["ui-search-index"],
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

  // Live status, without becoming a background load on the instance.
  //
  // useVisiblePolling only runs while this component is mounted AND the tab is
  // visible, so leaving the page or backgrounding the browser stops it dead --
  // nothing here polls on behalf of a page nobody is looking at. The interval
  // then follows the work: about three seconds while a run is actually moving
  // (the indexer stamps progress roughly every two), and half a minute when
  // nothing is happening. The Session tab has no live state to chase, so it
  // does not poll at all.
  const watchingIndex = tab === "index" || tab === "runs";
  useVisiblePolling(
    loadSearchStatus,
    status === "connected" && watchingIndex,
    pollIntervalFor(searchStatus),
  );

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

  // What the operator needs after pressing the button, and nothing else. The
  // run id was the loudest thing in every one of these lines and is the least
  // useful: the state it identified is now drawn live above the button.
  function describeFullReindexResult(result: SearchIndexerReindexResult): string {
    if (!result.ok) return `Couldn't start the rebuild: ${result.error ?? "unknown error"}`;
    if (result.accepted) {
      return result.alreadyRunning
        ? "Already rebuilding. Progress is shown above."
        : "Rebuild started. Progress is shown above.";
    }
    if (result.skipped) return "Everything was already up to date, so nothing changed.";
    const indexed = (result.indexed ?? 0).toLocaleString();
    const deleted = result.deleted ?? 0;
    return deleted > 0
      ? `Rebuilt: ${indexed} indexed, ${deleted.toLocaleString()} removed.`
      : `Rebuilt: ${indexed} indexed.`;
  }

  const recentRuns = searchStatus?.runs?.recent ?? [];

  const tabStatus: { tone: "ok" | "warn" | "bad" | "unknown"; label: string } =
    tab === "session"
      ? sessionIndexLoading
        ? { tone: "unknown", label: "Loading…" }
        : sessionIndexStats
          ? { tone: "ok", label: `${sessionIndexStats.total} sessions` }
          : { tone: "unknown", label: "Unknown" }
      : indexHealth(searchStatus, Date.now(), searchStatusLoading);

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
          <SearchIndexPanel
            status={searchStatus}
            loading={searchStatusLoading}
            reindexing={reindexing}
            reindexResult={reindexResult}
            onRefresh={() => void loadSearchStatus()}
            onFullReindex={() => void handleFullReindex()}
            describeReindexResult={describeFullReindexResult}
          />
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
