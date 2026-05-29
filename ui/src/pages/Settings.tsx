import { useCallback, useEffect, useState } from "react";
import { useSearchParams, useParams, useNavigate } from "react-router-dom";
import { useTheme } from "next-themes";
import { Loader2, Sun, Moon, Monitor, Code, RotateCw } from "lucide-react";
import { useDevMode } from "@/contexts/DevModeContext";
import { DEVELOPMENT_ENABLED, useDevelopmentMode } from "@/contexts/DevelopmentModeContext";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import PageShell from "@/components/PageShell";
import { BrandingSettingsForm } from "@/components/branding/BrandingSettingsForm";
import { loadConfig, saveConfig, defaultConfig } from "@/gateway/settings";
import { useGateway, useGatewayStatus, useServerInfo } from "@/gateway/hooks";
import { useJobsApi, type SearchIndexerStatus, type SearchIndexerReindexResult, type FoldStatus, type FoldProject, type FoldProjectStats, type NamedWorkspace, type SessionIndexStats, type SessionIndexReindexResult } from "@/gateway/jobsApi";
import { useAgentList } from "@/monitors/hooks";
import { ConnectionStatus } from "@/components/setup/ConnectionStatus";
import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { ModelsSection } from "@/components/settings/ModelsSection";
import { VoiceSettingsSection } from "@/components/settings/VoiceSettingsSection";
import { VoiceHealthSection } from "@/components/settings/VoiceHealthSection";
import type { GatewayConfig } from "@/gateway/types";

/** Dev version: MM.DD.HHMM timestamp of when the UI was built/loaded. */
const UI_VERSION = (() => {
  const v = import.meta.env.VITE_APP_VERSION;
  if (v && v !== "0.0.0") return v;
  const now = new Date();
  const mo = now.getMonth() + 1;
  const dd = now.getDate();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  return `${mo}.${dd}.${hh}${mm}`;
})();

const settingsTabs = ["Site", "Gateway", "Providers", "Appearance", "Search", "Fold", "Voice"] as const;
type SettingsTab = (typeof settingsTabs)[number];

// Tabs hidden from the visible tab bar UNLESS Development mode is on.
// The full `settingsTabs` list is still used for URL → tab resolution so
// saved deep links like `/settings/gateway` still resolve their content;
// we just don't render the chip in the bar by default. Flip the
// Development toggle in Settings → Site to reveal Gateway / Search /
// Fold — those panels expose internal-leaning diagnostics
// (build versions, search-indexer status, Fold provenance) that we want
// available to power users without crowding the default chrome.
const HIDDEN_SETTINGS_TABS: ReadonlySet<SettingsTab> = new Set(["Gateway", "Search", "Fold"]);

export default function Settings() {
  // Development mode reveals the diagnostic tabs (Gateway / Search /
  // Fold) and the Development sidebar items. Persisted in localStorage
  // via DevelopmentModeContext; toggled in Settings → Site.
  const { developmentMode } = useDevelopmentMode();
  const gateway = useGateway();
  const jobsApi = useJobsApi();
  const { status, error } = useGatewayStatus();
  const serverInfo = useServerInfo();
  const agents = useAgentList();
  const [form, setForm] = useState<GatewayConfig>(loadConfig);
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const wildcard = useParams()["*"] ?? "";
  const urlTab = wildcard.split("/").filter(Boolean)[0] ?? searchParams.get("tab") ?? null;
  const [activeTab, setActiveTabState] = useState<SettingsTab>(() => {
    if (urlTab) {
      const match = settingsTabs.find((t) => t.toLowerCase() === urlTab.toLowerCase());
      if (match) return match;
    }
    return "Site";
  });
  const setActiveTab = useCallback((tab: SettingsTab) => {
    setActiveTabState(tab);
    if (tab === "Site") navigate("/settings", { replace: true });
    else navigate(`/settings/${tab.toLowerCase()}`, { replace: true });
  }, [navigate]);
  const [searchStatus, setSearchStatus] = useState<SearchIndexerStatus | null>(null);
  const [searchStatusLoading, setSearchStatusLoading] = useState(false);
  const [reindexing, setReindexing] = useState(false);
  const [reindexResult, setReindexResult] = useState<SearchIndexerReindexResult | null>(null);
  const [foldStatus, setFoldStatus] = useState<FoldStatus | null>(null);
  const [foldProjects, setFoldProjects] = useState<FoldProject[]>([]);
  const [foldProjectsTotal, setFoldProjectsTotal] = useState(0);
  const [foldLoading, setFoldLoading] = useState(false);
  const [foldStats, setFoldStats] = useState<Record<string, FoldProjectStats>>({});
  const [pluginBuild, setPluginBuild] = useState<{ version?: string; commit: string; builtAt: string } | null>(null);
  const [sessionIndexStats, setSessionIndexStats] = useState<SessionIndexStats | null>(null);
  const [sessionIndexLoading, setSessionIndexLoading] = useState(false);
  const [sessionReindexing, setSessionReindexing] = useState(false);
  const [sessionReindexResult, setSessionReindexResult] = useState<SessionIndexReindexResult | null>(null);
  const [voiceBotVersion, setVoiceBotVersion] = useState<string | null>(null);

  // Persist on every change
  useEffect(() => {
    saveConfig(form);
  }, [form]);

  function set(field: keyof GatewayConfig, value: string) {
    setForm(f => ({ ...f, [field]: value }));
  }

  const loadSearchStatus = useCallback(async () => {
    setSearchStatusLoading(true);
    try {
      const next = await jobsApi.getSearchIndexerStatus();
      setSearchStatus(next);
    } finally {
      setSearchStatusLoading(false);
    }
  }, [jobsApi]);

  async function handleFullReindex() {
    setReindexing(true);
    setReindexResult(null);
    try {
      const result = await jobsApi.reindexSearchFull();
      setReindexResult(result);
      const nextStatus = await jobsApi.getSearchIndexerStatus();
      setSearchStatus(nextStatus);
      if (result.ok && result.accepted) {
        window.setTimeout(() => {
          void loadSearchStatus();
        }, 1_500);
      }
    } finally {
      setReindexing(false);
    }
  }

  function describeFullReindexResult(result: SearchIndexerReindexResult): string {
    if (!result.ok) {
      return `Full reindex failed: ${result.error ?? "unknown error"}`;
    }
    if (result.accepted) {
      if (result.alreadyRunning) {
        return `Full reindex already running. Run ${result.runId ?? "unknown"} is still in progress.`;
      }
      return `Full reindex queued. Run ${result.runId ?? "unknown"} is now running in the background.`;
    }
    if (result.skipped) {
      return `Full reindex completed. Run ${result.runId ?? "unknown"} found no changes.`;
    }
    return `Full reindex completed. Run ${result.runId ?? "unknown"} indexed ${result.indexed ?? 0} documents and deleted ${result.deleted ?? 0}.`;
  }

  const loadSessionIndexStats = useCallback(async () => {
    setSessionIndexLoading(true);
    try {
      const stats = await jobsApi.getSessionIndexStats();
      setSessionIndexStats(stats);
    } finally {
      setSessionIndexLoading(false);
    }
  }, [jobsApi]);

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

  const loadFoldStatus = useCallback(async () => {
    setFoldLoading(true);
    try {
      const [st, proj, workspaces] = await Promise.all([
        jobsApi.getFoldStatus().catch(() => null),
        jobsApi.getFoldProjects().catch(() => ({ projects: [] as FoldProject[], total: 0 })),
        jobsApi.listNamedWorkspaces().catch(() => [] as NamedWorkspace[]),
      ]);
      setFoldStatus(st);
      setFoldProjects(proj.projects);
      setFoldProjectsTotal(proj.total);

      // Fetch stats for each workspace with Fold attached
      const foldWorkspaces = workspaces.filter((w) => w.foldProjectId);
      const statsEntries = await Promise.all(
        foldWorkspaces.map(async (w) => {
          const s = await jobsApi.getFoldStats(w.id).catch(() => null);
          return s ? ([w.foldProjectId!, s] as const) : null;
        }),
      );
      const statsMap: Record<string, FoldProjectStats> = {};
      for (const entry of statsEntries) {
        if (entry) statsMap[entry[0]] = entry[1];
      }
      setFoldStats(statsMap);
    } finally {
      setFoldLoading(false);
    }
  }, [jobsApi]);

  useEffect(() => {
    if (status !== "connected") return;
    void loadSearchStatus();
    void loadFoldStatus();
    void loadSessionIndexStats();
    void jobsApi.ping().then((r) => setPluginBuild(r?.build ?? null));
    gateway?.request("voice.tunnel.status", {}).then((res) => {
      const payload = res?.payload as { voiceBotVersion?: string } | undefined;
      if (res?.ok && payload?.voiceBotVersion) setVoiceBotVersion(payload.voiceBotVersion);
    }).catch(() => {});
  }, [status, loadSearchStatus, loadFoldStatus, loadSessionIndexStats, jobsApi, gateway]);

  const inputCls = "w-full bg-input border border-border rounded-lg px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:ring-1 focus:ring-ring";
  const latestRun = searchStatus?.runs?.latest;
  const documentsByType = Object.entries(searchStatus?.documents?.byType ?? {});
  const recentRuns = searchStatus?.runs?.recent ?? [];
  const stickyHeader = (
    <div className="flex items-center border-b border-border bg-card px-4 overflow-x-auto scrollbar-none">
      {settingsTabs.filter((tab) => developmentMode || !HIDDEN_SETTINGS_TABS.has(tab)).map((tab) => {
        const isActive = activeTab === tab;
        return (
          <button
            key={tab}
            onClick={() => setActiveTab(tab)}
            className={`flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
              isActive
                ? "border-primary text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {tab}
          </button>
        );
      })}
    </div>
  );

  return (
    <PageShell maxWidth="full" stickyHeader={stickyHeader} fullBleedHeader>
      <div className="space-y-6">
        {activeTab === "Site" ? (
          <SiteSection
            uiVersion={UI_VERSION}
            pluginVersion={pluginBuild?.version}
            gatewayVersion={serverInfo?.version}
            buildCommit={pluginBuild && pluginBuild.commit !== "unknown" ? pluginBuild.commit : undefined}
            buildTime={pluginBuild?.builtAt}
            foldVersion={foldStatus?.version}
            voiceVersion={voiceBotVersion}
            searchVersion={searchStatus?.version}
          />
        ) : null}

        {activeTab === "Gateway" ? (
            <div className="bg-card border border-border rounded-xl p-6 space-y-5">
              <div>
                <h2 className="text-base font-semibold text-foreground mb-0.5">Connection</h2>
                <p className="text-xs text-muted-foreground">Current instance connection and session settings.</p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">Instance</div>
                  <div className="text-sm text-foreground">{form.sidecarUrl || "Not configured"}</div>
                </div>

                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">Gateway</div>
                  <div className="text-sm text-foreground">{form.url || "Not connected"}</div>
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground">Session Key</label>
                  <input
                    className={inputCls}
                    placeholder="team-agent-main"
                    value={form.sessionKey}
                    onChange={e => set("sessionKey", e.target.value)}
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground">Language</label>
                  <input
                    className={inputCls}
                    placeholder="English"
                    value={form.language}
                    onChange={e => set("language", e.target.value)}
                  />
                </div>
              </div>

              <ConnectionStatus
                status={status}
                error={error}
                serverInfo={serverInfo}
                agentCount={agents.length}
              />

              <div className="flex items-center gap-3 pt-1">
                <button
                  onClick={() => {
                    if (!window.confirm("Restart the gateway? The UI will briefly disconnect.")) return;
                    gateway?.request("gateway.restart", {}).catch(() => {});
                    window.location.reload();
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-xl border border-border hover:bg-accent hover:text-accent-foreground transition-colors"
                  title="Restart gateway"
                >
                  <RotateCw className="w-3.5 h-3.5" />
                  Restart Gateway
                </button>
              </div>
            </div>
        ) : null}

        {activeTab === "Providers" ? (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
            <ModelsSection />
            <ProvidersSection />
          </div>
        ) : null}

        {activeTab === "Voice" ? (
          <div className="space-y-6">
            <VoiceHealthSection />
            <VoiceSettingsSection agents={agents} />
          </div>
        ) : null}

        {activeTab === "Appearance" ? (
          <AppearanceSection />
        ) : null}

        {activeTab === "Search" ? (
          <div className="space-y-6">

            {/* Session Index */}
            <div className="bg-card border border-border rounded-xl p-6 space-y-5">
              <div>
                <h2 className="text-base font-semibold text-foreground mb-0.5">Session Index</h2>
                <p className="text-xs text-muted-foreground">
                  Local index of all chat sessions. Populated automatically via hooks; use re-index to backfill existing sessions.
                </p>
              </div>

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

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">Oldest Session</div>
                  <div className="text-foreground">{formatDateTime(sessionIndexStats?.oldestAt ?? undefined)}</div>
                </div>
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">Latest Activity</div>
                  <div className="text-foreground">{formatDateTime(sessionIndexStats?.newestAt ?? undefined)}</div>
                </div>
              </div>

              {sessionIndexStats && Object.keys(sessionIndexStats.byAgent).length > 0 && (
                <div className="space-y-2">
                  <div className="text-xs font-medium text-muted-foreground">Sessions By Agent</div>
                  <div className="flex flex-wrap gap-1.5">
                    {Object.entries(sessionIndexStats.byAgent).map(([agent, count]) => (
                      <span key={agent} className="rounded-full border border-border px-2 py-0.5 text-xs text-foreground">
                        {agent}: {count}
                      </span>
                    ))}
                  </div>
                </div>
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
                  Re-index All Sessions
                </button>
              </div>

              {sessionReindexResult && (
                <div className={`rounded-lg border px-3 py-2 text-sm ${sessionReindexResult.ok ? "border-border text-foreground" : "border-destructive/40 text-destructive"}`}>
                  {sessionReindexResult.ok
                    ? `Processed ${sessionReindexResult.processed ?? 0} sessions (${sessionReindexResult.created ?? 0} new, ${sessionReindexResult.updated ?? 0} updated).`
                    : `Re-index failed: ${sessionReindexResult.error ?? "unknown error"}`}
                </div>
              )}
            </div>

            {/* Search Indexer */}
            <div className="bg-card border border-border rounded-xl p-6 space-y-5">
              <div>
                <h2 className="text-base font-semibold text-foreground mb-0.5">Search Index</h2>
                <p className="text-xs text-muted-foreground">
                  Check whether the search indexer is reachable and trigger a full resync if the index needs rebuilding.
                  {searchStatus?.version && <span className="ml-2 font-mono">v{searchStatus.version}</span>}
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">Configured</div>
                  <div className="text-foreground">{searchStatus ? (searchStatus.configured ? "Yes" : "No") : "Unknown"}</div>
                </div>
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">Indexer Status</div>
                  <div className="text-foreground">
                    {searchStatusLoading ? "Checking..." : searchStatus ? (searchStatus.ok ? "Healthy" : "Unavailable") : "Unknown"}
                  </div>
                </div>
                <div className="space-y-1 sm:col-span-2">
                  <div className="text-xs font-medium text-muted-foreground">Indexer URL</div>
                  <div className="text-foreground break-all">{searchStatus?.url || "Not configured in plugin runtime"}</div>
                </div>
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">Index Name</div>
                  <div className="text-foreground">{searchStatus?.indexName || "Unknown"}</div>
                </div>
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">Indexed Documents</div>
                  <div className="text-foreground">{searchStatus?.documents?.total ?? 0}</div>
                </div>
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">Meili Documents</div>
                  <div className="text-foreground">{searchStatus?.documents?.meiliNumberOfDocuments ?? 0}</div>
                </div>
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">Successful Runs</div>
                  <div className="text-foreground">{searchStatus?.runs?.successful ?? 0}</div>
                </div>
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">Failed Runs</div>
                  <div className="text-foreground">{searchStatus?.runs?.failed ?? 0}</div>
                </div>
                {searchStatus?.watchers ? (
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-muted-foreground">File Watchers</div>
                    <div className="text-foreground">{searchStatus.watchers.watcherCount} roots, {searchStatus.watchers.workspaceCount} workspaces</div>
                  </div>
                ) : null}
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">Last Indexed</div>
                  <div className="text-foreground">{formatDateTime(searchStatus?.documents?.lastIndexedAt)}</div>
                </div>
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">Last Finished Run</div>
                  <div className="text-foreground">{formatDateTime(searchStatus?.runs?.lastFinishedAt)}</div>
                </div>
                {latestRun ? (
                  <div className="space-y-2 sm:col-span-2">
                    <div className="text-xs font-medium text-muted-foreground">Latest Run</div>
                    <div className="rounded-xl border border-border bg-muted/30 p-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${latestRun.status === "done" ? "bg-success/15 text-success" : latestRun.status === "failed" ? "bg-destructive/10 text-destructive" : "bg-muted text-muted-foreground"}`}>
                          {latestRun.status === "done" ? "Completed" : latestRun.status === "failed" ? "Failed" : latestRun.status ?? "Run"}
                        </span>
                        <span className="text-sm font-medium text-foreground">
                          {describeRun(latestRun)}
                        </span>
                      </div>
                      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
                        <RunMetric label="Processed" value={latestRun.processedCount ?? 0} />
                        <RunMetric label="Updated" value={latestRun.upsertedCount ?? 0} />
                        <RunMetric label="Deleted" value={latestRun.deletedCount ?? 0} />
                        <RunMetric label="Errors" value={latestRun.errorCount ?? 0} />
                      </div>
                      <div className="mt-3 text-xs text-muted-foreground">
                        {`${formatDateTime(latestRun.startedAt)} -> ${formatDateTime(latestRun.finishedAt)}`}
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
                  <div className="space-y-2 sm:col-span-2">
                    <div className="text-xs font-medium text-muted-foreground">Documents By Type</div>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                      {documentsByType.map(([type, count]) => (
                        <div key={type} className="rounded-lg border border-border px-3 py-2">
                          <div className="text-xs text-muted-foreground">{type}</div>
                          <div className="text-sm text-foreground">{count}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
                {searchStatus?.error ? (
                  <div className="space-y-1 sm:col-span-2">
                    <div className="text-xs font-medium text-muted-foreground">Last Error</div>
                    <div className="text-destructive break-all">{searchStatus.error}</div>
                  </div>
                ) : null}
              </div>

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

              {recentRuns.length > 0 ? (
                <div className="space-y-2">
                  <div>
                    <h3 className="text-sm font-medium text-foreground">Recent Runs</h3>
                    <p className="text-xs text-muted-foreground">The latest 20 indexing runs are kept automatically.</p>
                  </div>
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
              ) : null}
            </div>
          </div>
        ) : null}

        {activeTab === "Fold" ? (
          <div className="bg-card border border-border rounded-xl p-6 space-y-5">
            <div>
              <h2 className="text-base font-semibold text-foreground mb-0.5">Fold Semantic Index</h2>
              <p className="text-xs text-muted-foreground">
                Fold provides semantic search and memory for workspaces. It indexes code and documents into vector embeddings.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
              <div className="space-y-1">
                <div className="text-xs font-medium text-muted-foreground">Configured</div>
                <div className="text-foreground">{foldStatus ? (foldStatus.configured ? "Yes" : "No") : "Unknown"}</div>
              </div>
              <div className="space-y-1">
                <div className="text-xs font-medium text-muted-foreground">Status</div>
                <div className="text-foreground">
                  {foldLoading ? "Checking..." : foldStatus ? (foldStatus.healthy ? "Healthy" : "Unavailable") : "Unknown"}
                </div>
              </div>
              <div className="space-y-1">
                <div className="text-xs font-medium text-muted-foreground">URL</div>
                <div className="text-foreground break-all">{foldStatus?.url || "Not configured"}</div>
              </div>
              <div className="space-y-1">
                <div className="text-xs font-medium text-muted-foreground">Version</div>
                <div className="text-foreground">{foldStatus?.version || "Unknown"}</div>
              </div>
              <div className="space-y-1">
                <div className="text-xs font-medium text-muted-foreground">Total Projects</div>
                <div className="text-foreground">{foldProjectsTotal}</div>
              </div>
              {searchStatus?.watchers?.foldNotifier ? (
                <>
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-muted-foreground">Change Notifier</div>
                    <div className="text-foreground">
                      {searchStatus.watchers.foldNotifier.flushCount} flushes sent
                    </div>
                  </div>
                  {searchStatus.watchers.foldNotifier.pendingWorkspaces > 0 ? (
                    <div className="space-y-1">
                      <div className="text-xs font-medium text-muted-foreground">Pending Changes</div>
                      <div className="text-foreground">
                        {searchStatus.watchers.foldNotifier.totalPendingFiles} files across {searchStatus.watchers.foldNotifier.pendingWorkspaces} workspace{searchStatus.watchers.foldNotifier.pendingWorkspaces !== 1 ? "s" : ""}
                      </div>
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>

            {foldProjects.length > 0 && (
              <div className="space-y-2">
                <h3 className="text-sm font-medium text-foreground">Projects</h3>
                <div className="space-y-2">
                  {foldProjects.map((proj) => {
                    const projStats = foldStats[proj.id];
                    const sourceEntries = Object.entries(projStats?.memories_by_source ?? {}).filter(([, v]) => v > 0);
                    const typeEntries = Object.entries(projStats?.memories_by_type ?? {}).filter(([, v]) => v > 0);
                    return (
                      <div key={proj.id} className="rounded-xl border border-border bg-muted/30 px-4 py-3">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-foreground">{proj.name}</span>
                          <span className="text-xs font-mono text-muted-foreground bg-muted px-1.5 py-0.5 rounded">{proj.slug}</span>
                        </div>
                        <div className="mt-2 grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                          <div>
                            <span className="text-muted-foreground">Provider: </span>
                            <span className="text-foreground">{proj.provider}</span>
                          </div>
                          <div>
                            <span className="text-muted-foreground">Branch: </span>
                            <span className="text-foreground">{proj.default_branch || "—"}</span>
                          </div>
                        </div>
                        {projStats && (
                          <>
                            <div className="mt-3 grid grid-cols-3 gap-2">
                              <RunMetric label="Memories" value={projStats.total_memories} />
                              <RunMetric label="Vectors" value={projStats.total_vectors} />
                              <RunMetric label="Links" value={projStats.total_links} />
                            </div>
                            {sourceEntries.length > 0 && (
                              <div className="mt-2">
                                <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground mb-1">By Source</div>
                                <div className="flex flex-wrap gap-1.5">
                                  {sourceEntries.map(([source, count]) => (
                                    <span key={source} className="rounded-full border border-border px-2 py-0.5 text-xs text-foreground">
                                      {source}: {count}
                                    </span>
                                  ))}
                                </div>
                              </div>
                            )}
                            {typeEntries.length > 0 && (
                              <div className="mt-2">
                                <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground mb-1">By Type</div>
                                <div className="flex flex-wrap gap-1.5">
                                  {typeEntries.map(([type, count]) => (
                                    <span key={type} className="rounded-full border border-border px-2 py-0.5 text-xs text-foreground">
                                      {type}: {count}
                                    </span>
                                  ))}
                                </div>
                              </div>
                            )}
                          </>
                        )}
                        <div className="mt-2 text-xs text-muted-foreground">
                          Created {formatDateTime(proj.created_at)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {foldStatus && !foldStatus.configured && (
              <div className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-sm text-muted-foreground">
                Fold is not configured. Set <code className="text-xs bg-muted px-1 py-0.5 rounded">FOLD_URL</code> and <code className="text-xs bg-muted px-1 py-0.5 rounded">FOLD_TOKEN</code> environment variables.
              </div>
            )}

            <div className="flex items-center gap-3 pt-1">
              <button
                onClick={() => void loadFoldStatus()}
                disabled={foldLoading}
                className="px-4 py-2 rounded-lg border border-border text-sm font-medium hover:bg-accent transition-colors disabled:opacity-50 flex items-center gap-2"
              >
                {foldLoading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Refresh Status
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </PageShell>
  );
}

type SiteSectionProps = {
  uiVersion: string;
  pluginVersion?: string;
  gatewayVersion?: string;
  buildCommit?: string;
  buildTime?: string;
  foldVersion?: string;
  voiceVersion?: string | null;
  searchVersion?: string;
};

function SiteSection({
  uiVersion,
  pluginVersion,
  gatewayVersion,
  buildCommit,
  buildTime,
  foldVersion,
  voiceVersion,
  searchVersion,
}: SiteSectionProps) {
  const { settings, update } = useSiteSettings();
  const { devMode, setDevMode } = useDevMode();
  const { developmentMode, setDevelopmentMode } = useDevelopmentMode();
  const inputCls = "w-full bg-background border border-border rounded-lg px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:ring-1 focus:ring-ring";

  // Restored from aa9047f9 "feat(ui): move version panel to Site tab with
  // improved layout". The original sat at the top and was always shown;
  // per Antoine + Frank we now gate it behind Development and pin it to
  // the bottom of the Site tab so it reads as debug info, not chrome.
  const versionRows: Array<{ label: string; version?: string | null }> = [
    { label: "Gateway", version: gatewayVersion },
    { label: "Orchestrator", version: pluginVersion },
    { label: "UI", version: uiVersion },
    { label: "Fold", version: foldVersion },
    { label: "Voice", version: voiceVersion },
    { label: "Search", version: searchVersion },
  ];

  return (
    <div className="space-y-6">

    {/* Branding */}
    <div className="bg-card border border-border rounded-xl p-6 space-y-5">
      <BrandingSettingsForm />
    </div>

    <div className="bg-card border border-border rounded-xl p-6 space-y-4">
      <div>
        <h2 className="text-base font-semibold text-foreground mb-0.5">User</h2>
        <p className="text-xs text-muted-foreground">Your personal name inside this workspace.</p>
      </div>

      <div className="flex max-w-[360px] flex-col gap-1.5">
        <input
          className={inputCls}
          autoComplete="off"
          placeholder="User"
          value={settings.userName}
          onChange={(e) => {
            void update({ userName: e.target.value }).catch((error) => {
              console.error("[site-settings] failed to save user name", error);
            });
          }}
        />
      </div>
    </div>

    <div className="bg-card border border-border rounded-xl p-6 space-y-5">
      <div>
        <h2 className="text-base font-semibold text-foreground mb-0.5">Advanced</h2>
        <p className="text-xs text-muted-foreground">Show advanced tabs and debugging tools in the sidebar.</p>
      </div>

      <div className="flex items-center gap-3 flex-wrap">
        <button
          onClick={() => setDevMode(!devMode)}
          className={`flex items-center gap-2 px-4 py-2.5 rounded-lg border text-sm font-medium transition-colors ${
            devMode
              ? "border-primary bg-primary/10 text-primary"
              : "border-border text-muted-foreground hover:text-foreground hover:bg-accent"
          }`}
        >
          <Code className="w-4 h-4" />
          Advanced: {devMode ? "Enabled" : "Disabled"}
        </button>
        {DEVELOPMENT_ENABLED && (
          <button
            onClick={() => setDevelopmentMode(!developmentMode)}
            className={`flex items-center gap-2 px-4 py-2.5 rounded-lg border text-sm font-medium transition-colors ${
              developmentMode
                ? "border-primary bg-primary/10 text-primary"
                : "border-border text-muted-foreground hover:text-foreground hover:bg-accent"
            }`}
          >
            <Code className="w-4 h-4" />
            Development: {developmentMode ? "Enabled" : "Disabled"}
          </button>
        )}
      </div>
    </div>

    {/*
     * System Versions panel — restored from aa9047f9 (April 2026).
     * Six labelled containers in a 2-col (sm: 3-col) grid: Gateway,
     * Orchestrator, UI, Fold, Voice, Search. Each value falls back to
     * an italic "Not available" when the upstream RPC hasn't reported
     * yet. Build commit + builtAt are surfaced as a subtitle when the
     * plugin reports them (eg `Build a1b2c3d (5/29/2026, 10:54 AM)`).
     * Bottom of the Site tab, gated by Development to match Frank's
     * "put it at the bottom" debug ask.
     */}
    {developmentMode && (
      <div className="bg-card border border-border rounded-xl p-6 space-y-5">
        <div>
          <h2 className="text-base font-semibold text-foreground mb-0.5">System Versions</h2>
          <p className="text-xs text-muted-foreground">
            Component versions for the running instance.
            {buildCommit && (
              <span className="ml-1 font-mono">
                Build {buildCommit}{buildTime ? ` (${formatDateTime(buildTime)})` : ""}
              </span>
            )}
          </p>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {versionRows.map(({ label, version }) => (
            <div
              key={label}
              className="rounded-lg border border-border bg-muted/30 px-3 py-2.5"
            >
              <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</div>
              <div className="text-sm font-mono font-medium text-foreground mt-0.5">
                {version ? `v${version}` : <span className="text-muted-foreground italic font-sans text-xs">Not available</span>}
              </div>
            </div>
          ))}
        </div>
      </div>
    )}
    </div>
  );
}

const themeOptions = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
] as const;

function AppearanceSection() {
  const { theme, setTheme } = useTheme();

  return (
    <div className="space-y-6">
      <div className="bg-card border border-border rounded-xl p-6 space-y-5">
        <div>
          <h2 className="text-base font-semibold text-foreground mb-0.5">Theme</h2>
          <p className="text-xs text-muted-foreground">Choose how the interface looks.</p>
        </div>

        <div className="flex gap-3">
          {themeOptions.map(({ value, label, icon: Icon }) => {
            const active = theme === value;
            return (
              <button
                key={value}
                onClick={() => setTheme(value)}
                className={`flex items-center gap-2 px-4 py-2.5 rounded-lg border text-sm font-medium transition-colors ${
                  active
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-border text-muted-foreground hover:text-foreground hover:bg-accent"
                }`}
              >
                <Icon className="w-4 h-4" />
                {label}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function formatDateTime(value?: string): string {
  if (!value) return "Unknown";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString();
}

function describeRun(run: {
  runType?: string;
  source?: string;
}): string {
  const typeLabels: Record<string, string> = {
    full: "Full resync",
    scope: "Scope reindex",
    replace: "Replace",
    incremental: "Incremental",
  };
  const runType = typeLabels[run.runType ?? ""] ?? run.runType ?? "Run";
  const source = run.source && run.source !== "all" ? ` \u2022 ${run.source}` : "";
  return `${runType}${source}`;
}

function RunMetric({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-border bg-card px-3 py-2">
      <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="text-sm font-medium text-foreground">{value}</div>
    </div>
  );
}
