import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams, useParams, useNavigate } from "react-router-dom";
import { useTheme } from "next-themes";
import { Loader2, Sun, Moon, Monitor, Code, RotateCw, DatabaseZap } from "lucide-react";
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
import { ModelsMovedShortcut } from "@/components/settings/ModelsSection";
import { RoutingSection } from "@/components/settings/RoutingSection";
import { ImagesSection } from "@/components/settings/ImagesSection";
import { ProviderStatusBar } from "@/components/settings/ProviderStatusBar";
import { VoiceSettingsSection } from "@/components/settings/VoiceSettingsSection";
import { VoiceHealthSection } from "@/components/settings/VoiceHealthSection";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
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

// "Appearance" lives inside the Site tab now (bottom section); /settings/appearance
// deep links fall back to Site.
const settingsTabs = ["Site", "Gateway", "Providers", "Models", "Images", "Search", "Fold", "Voice"] as const;
type SettingsTab = (typeof settingsTabs)[number];

// Tab-bar chip labels for tabs whose display text differs from their key. The
// keys stay "Models"/"Images" so the /settings/models routing (RoutingSection
// sub-tabs) and existing deep links keep working -- only the chip text changes.
const TAB_LABELS: Partial<Record<SettingsTab, string>> = {
  Models: "Agent Models",
  Images: "Image Models",
};

// Page-level site-assist definition. autoOpen brings the panel up in its
// greeter state when the operator lands anywhere in Settings (no session, no
// chat runtime until they engage). Tab-level definitions (e.g. the Models
// sub-tabs in RoutingSection) override this one while their tab is active.
const SETTINGS_ASSIST = defineAssist({
  id: "settings",
  title: "Settings",
  coverage: {
    level: "info",
    notes:
      "The Models tab has dedicated coverage; other tabs rely on general platform knowledge and tools.",
  },
  summary:
    "Settings: gateway and platform configuration in tabs (Site, Gateway, Providers, Models, Voice, " +
    "Search, Fold). The on-screen markers name the active tab. Most settings map to gateway config " +
    "or dedicated tools.",
  panel: {
    autoOpen: true,
    intro: "Easy can help you with settings, just ask here.",
    placeholder: "Ask about settings…",
  },
});

// Tab-level definitions for the tabs whose content lives in this file (Site,
// Search, Fold). Models/Providers/Voice publish their own from their section
// components. Each overrides SETTINGS_ASSIST while its tab is active; the Site
// def keeps the auto-open greeter because Site is the default landing tab.
const SITE_ASSIST_DEF = defineAssist({
  id: "settings-site",
  title: "Site",
  coverage: {
    level: "partial",
    notes:
      "Branding and the workspace name are editable through config; the Advanced/Development toggles " +
      "and Restart Gateway are operator actions, and the version display is read-only.",
  },
  summary:
    "Settings → Site: instance branding (name, logo, accent colour), the workspace user name, the " +
    "Advanced and Development toggles, a Flush Caches button (clears model/provider caches, no " +
    "restart), a light Restart Gateway, and read-only component versions.",
  skills: ["ui-site"],
  panel: {
    autoOpen: true,
    intro: "Easy can help you with settings, just ask here.",
    placeholder: "Ask about settings…",
    title: "Site",
  },
  prompts: [
    {
      id: "update-branding",
      label: "Update my branding",
      mode: "draft",
      prompt:
        "Help me update my instance branding -- the name, logo and accent colour. Tell me exactly " +
        "what you'll change before saving.",
    },
    {
      id: "flush-stale-models",
      label: "My models look out of date",
      prompt:
        "My model or provider list looks stale. Flush the model and provider caches and tell me " +
        "whether that fixed it.",
    },
  ],
});

const SEARCH_ASSIST_DEF = defineAssist({
  id: "settings-search",
  title: "Search",
  coverage: {
    level: "info",
    notes:
      "Reindex is an operator button; no write actions are wired here. To actually search, use the " +
      "context_search tool rather than this page.",
  },
  summary:
    "Settings → Search: diagnostics for the local full-text index that powers context_search over " +
    "chats, sessions, workspace files and documents -- index health, recent indexing runs, " +
    "document-type counts, and Full Reindex (plus a session-index reindex). Behind the Advanced flag.",
  context:
    "This tab is read-only diagnostics. The index it describes is what the context_search tool " +
    "queries, so answer the operator's find/search questions by running context_search, not by " +
    "reading this page. Full Reindex rebuilds the index and is a heavy, operator-triggered action.",
  panel: {
    title: "Search",
    placeholder: "Ask about search or the index…",
  },
});

const FOLD_ASSIST_DEF = defineAssist({
  id: "settings-fold",
  title: "Fold",
  coverage: {
    level: "info",
    notes: "Read-only provenance and health; configuring Fold is a gateway concern, not a page action.",
  },
  summary:
    "Settings → Fold: status and provenance for the Fold semantic index -- connection state, indexed " +
    "projects and per-project stats (documents, last indexed). Fold is a semantic search source that " +
    "context_search can draw on alongside the local index. Behind the Advanced flag.",
  context:
    "Diagnostics only -- no agent write actions. Fold is the semantic search provider; when it is a " +
    "configured source the context_search tool can query it. Answer search questions with " +
    "context_search rather than from this page.",
  panel: {
    title: "Fold",
    placeholder: "Ask about Fold or semantic search…",
  },
});

// Tabs hidden from the visible tab bar by default. The full `settingsTabs`
// list is still used for URL → tab resolution so saved deep links like
// `/settings/search` still resolve their content; we just don't render the
// chip in the bar by default.
//
// Search and Fold expose power-user diagnostics (search-indexer status, Fold
// provenance) and are revealed by the Advanced flag (Settings → Site →
// Advanced). That flag is always available, including on deployed instances,
// so these stay reachable there. Gateway exposes internal connection plumbing
// and stays behind Development mode (build-time gated via
// VITE_ENABLE_DEVELOPMENT), which is off on production deploys.
const ADVANCED_SETTINGS_TABS: ReadonlySet<SettingsTab> = new Set(["Search", "Fold"]);
const DEVELOPMENT_SETTINGS_TABS: ReadonlySet<SettingsTab> = new Set(["Gateway"]);

/**
 * Drives a "Restart Gateway" button: fires gateway.restart and reports a
 * `restarting` flag so the button can show a spinner + disable itself. The flag
 * clears automatically once the socket has dropped and reconnected (the restart
 * round-trip), with a safety timeout in case the request never lands.
 */
function useGatewayRestart() {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [restarting, setRestarting] = useState(false);
  const sawDropRef = useRef(false);

  useEffect(() => {
    if (!restarting) return;
    if (status !== "connected") {
      sawDropRef.current = true;
    } else if (sawDropRef.current) {
      setRestarting(false);
      sawDropRef.current = false;
    }
  }, [status, restarting]);

  const restart = useCallback(() => {
    sawDropRef.current = false;
    setRestarting(true);
    gateway?.request("gateway.restart", {}).catch(() => {});
    // Safety net: if the gateway never actually drops (request failed), don't
    // leave the button spinning forever.
    window.setTimeout(() => setRestarting(false), 30_000);
  }, [gateway]);

  return { restarting, restart };
}

export default function Settings() {
  // Development mode reveals the diagnostic tabs (Gateway / Search /
  // Fold) and the Development sidebar items. Persisted in localStorage
  // via DevelopmentModeContext; toggled in Settings → Site.
  const { developmentMode } = useDevelopmentMode();
  const { devMode } = useDevMode();
  const gateway = useGateway();
  const jobsApi = useJobsApi();
  const { status, error } = useGatewayStatus();
  const serverInfo = useServerInfo();
  const agents = useAgentList();
  const { restarting, restart } = useGatewayRestart();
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
  // Site assist: register the page definition (auto-opens the greeter panel).
  useAssistDefinition(SETTINGS_ASSIST, "page");
  // ...and the active tab's own definition for the tabs this file renders
  // inline (Site/Search/Fold). Tab precedence overrides the page def; the
  // other tabs register their definitions from their section components.
  useAssistDefinition(
    activeTab === "Site"
      ? SITE_ASSIST_DEF
      : activeTab === "Search"
        ? SEARCH_ASSIST_DEF
        : activeTab === "Fold"
          ? FOLD_ASSIST_DEF
          : null,
    "tab",
  );
  // Follow URL changes made by in-page links (e.g. the Providers panel's
  // "Models have moved here" shortcut) -- the initial useState read only
  // covers the first mount.
  useEffect(() => {
    if (!urlTab) return;
    const match = settingsTabs.find((t) => t.toLowerCase() === urlTab.toLowerCase());
    if (match) setActiveTabState((current) => (current === match ? current : match));
  }, [urlTab]);
  // Search / Fold ride the always-available Advanced flag so they stay
  // reachable on deployed instances; Gateway stays behind Development mode.
  const isTabVisible = useCallback((tab: SettingsTab) => {
    if (ADVANCED_SETTINGS_TABS.has(tab)) return devMode;
    if (DEVELOPMENT_SETTINGS_TABS.has(tab)) return developmentMode;
    return true;
  }, [devMode, developmentMode]);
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
  // Live versions of the 5 platform components -- one centralised RPC
  // backed by `plugin/src/component-versions.ts`. Replaces the previous
  // four-call extraction (ping / voice.tunnel.status / fold.status /
  // search.indexer.status) for the version display. The other RPCs are
  // still called below for their non-version payloads.
  const [componentVersions, setComponentVersions] = useState<{
    gateway?: string;
    fold?: string;
    voice?: string;
    search?: string;
  }>({});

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
    // ping is still called -- we need the build commit/builtAt for the Site
    // panel below the version block; the `version` field is now ignored
    // (centralised through `getComponentVersions` instead).
    void jobsApi.ping().then((r) => setPluginBuild(r?.build ?? null));
    void jobsApi.getComponentVersions().then(setComponentVersions).catch(() => {});
  }, [status, loadSearchStatus, loadFoldStatus, loadSessionIndexStats, jobsApi]);

  const inputCls = "w-full bg-input border border-border rounded-lg px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:ring-1 focus:ring-ring";
  const latestRun = searchStatus?.runs?.latest;
  const documentsByType = Object.entries(searchStatus?.documents?.byType ?? {});
  const recentRuns = searchStatus?.runs?.recent ?? [];
  const stickyHeader = (
    <div className="flex items-center border-b border-border bg-card px-2 sm:px-4 overflow-x-auto scrollbar-none">
      {settingsTabs.filter(isTabVisible).map((tab) => {
        const isActive = activeTab === tab;
        return (
          <button
            key={tab}
            onClick={() => setActiveTab(tab)}
            className={`shrink-0 flex items-center gap-1.5 px-2.5 sm:px-4 py-2 sm:py-2.5 text-xs sm:text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
              isActive
                ? "border-primary text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {TAB_LABELS[tab] ?? tab}
          </button>
        );
      })}
    </div>
  );

  return (
    <PageShell maxWidth="full" stickyHeader={stickyHeader} fullBleedHeader>
      {/* data-assist-surface: the site-assist fallback marker -- the panel
          scans visible markers at send time so the agent knows which tab the
          operator is on even when the tab has no assist definition. */}
      <div className="space-y-6" data-assist-surface={`Settings › ${activeTab}`}>
        {activeTab === "Site" ? (
          <>
            <SiteSection
              uiVersion={UI_VERSION}
              gatewayVersion={componentVersions.gateway ?? serverInfo?.version}
              buildCommit={pluginBuild && pluginBuild.commit !== "unknown" ? pluginBuild.commit : undefined}
              buildTime={pluginBuild?.builtAt}
              foldVersion={componentVersions.fold}
              voiceVersion={componentVersions.voice}
              searchVersion={componentVersions.search}
            />
            <AppearanceSection />
          </>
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
                  disabled={restarting}
                  onClick={() => {
                    if (!window.confirm("Restart the gateway? The UI will briefly disconnect.")) return;
                    // No reload -- the restart drops the socket and the
                    // ConnectionManager rides out the reconnect with its overlay,
                    // keeping app state intact (a reload here caused a white flash).
                    restart();
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-xl border border-border hover:bg-accent hover:text-accent-foreground transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                  title="Restart gateway"
                >
                  <RotateCw className={`w-3.5 h-3.5 ${restarting ? "animate-spin" : ""}`} />
                  {restarting ? "Restarting…" : "Restart Gateway"}
                </button>
              </div>
            </div>
        ) : null}

        {activeTab === "Providers" ? (
          <div className="space-y-6">
            <ProviderStatusBar />
            {/* Provider connection + order live in the providers store (the
                ProvidersSection card order). The old auth-profile ordering
                section was removed -- provider/account order is set here now. */}
            <ProvidersSection />
            <ModelsMovedShortcut />
          </div>
        ) : null}

        {activeTab === "Models" ? (
          <RoutingSection />
        ) : null}

        {activeTab === "Voice" ? (
          <div className="space-y-6">
            <VoiceHealthSection />
            <VoiceSettingsSection />
          </div>
        ) : null}

        {activeTab === "Images" ? <ImagesSection /> : null}


        {activeTab === "Search" ? (
          <div className="space-y-6">

            {/* Session Index */}
            <div className="bg-card border border-border rounded-xl p-6 space-y-5">
              <SectionHeader
                title="Session Index"
                description="Cache that powers the sidebar's chat list. Kept current automatically as you chat. Rebuild only if the sidebar drifts (missing or stale rows): it refreshes counts and previews but never changes your chat titles."
                status={
                  sessionIndexLoading
                    ? { tone: "unknown", label: "Loading…" }
                    : sessionIndexStats
                      ? { tone: "ok", label: `${sessionIndexStats.total} sessions` }
                      : { tone: "unknown", label: "Unknown" }
                }
              />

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
            </div>

            {/* Search Indexer */}
            <div className="bg-card border border-border rounded-xl p-6 space-y-5">
              <SectionHeader
                title="Search Index"
                description={
                  <>
                    Check whether the search indexer is reachable and trigger a full resync if the index needs rebuilding.
                    {searchStatus?.version && <span className="ml-2 font-mono">v{searchStatus.version}</span>}
                  </>
                }
                status={
                  searchStatusLoading
                    ? { tone: "unknown", label: "Checking…" }
                    : !searchStatus
                      ? { tone: "unknown", label: "Unknown" }
                      : !searchStatus.configured
                        ? { tone: "warn", label: "Not configured" }
                        : searchStatus.ok
                          ? { tone: "ok", label: "Healthy" }
                          : { tone: "bad", label: "Unavailable" }
                }
              />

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
            <SectionHeader
              title="Fold Semantic Index"
              description="Fold provides semantic search and memory for workspaces. It indexes code and documents into vector embeddings."
              status={
                foldLoading
                  ? { tone: "unknown", label: "Checking…" }
                  : !foldStatus
                    ? { tone: "unknown", label: "Unknown" }
                    : !foldStatus.configured
                      ? { tone: "warn", label: "Not configured" }
                      : foldStatus.healthy
                        ? { tone: "ok", label: "Healthy" }
                        : { tone: "bad", label: "Unavailable" }
              }
            />

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <Metric label="Configured" value={foldStatus ? (foldStatus.configured ? "Yes" : "No") : "Unknown"} />
              <Metric label="Version" value={foldStatus?.version || "Unknown"} tone="mono" />
              <Metric label="Total Projects" value={foldProjectsTotal} />
              {searchStatus?.watchers?.foldNotifier ? (
                <Metric
                  label="Change Notifier"
                  value={`${searchStatus.watchers.foldNotifier.flushCount} flushes sent`}
                  tone="muted"
                />
              ) : null}
              {searchStatus?.watchers?.foldNotifier && searchStatus.watchers.foldNotifier.pendingWorkspaces > 0 ? (
                <Metric
                  label="Pending Changes"
                  value={`${searchStatus.watchers.foldNotifier.totalPendingFiles} files · ${searchStatus.watchers.foldNotifier.pendingWorkspaces} workspace${searchStatus.watchers.foldNotifier.pendingWorkspaces !== 1 ? "s" : ""}`}
                  tone="default"
                />
              ) : null}
              <Metric
                label="URL"
                value={foldStatus?.url || "Not configured"}
                tone={foldStatus?.url ? "mono" : "muted"}
                fullWidth
              />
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
  gatewayVersion?: string;
  buildCommit?: string;
  buildTime?: string;
  foldVersion?: string;
  voiceVersion?: string | null;
  searchVersion?: string;
};

function SiteSection({
  uiVersion,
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
  const gateway = useGateway();
  const { restarting, restart } = useGatewayRestart();
  const [showRestartModal, setShowRestartModal] = useState(false);
  const [flushState, setFlushState] = useState<"idle" | "flushing" | "done">("idle");
  const inputCls = "w-full bg-background border border-border rounded-lg px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:ring-1 focus:ring-ring";

  const versionRows: Array<{ label: string; version?: string | null }> = [
    { label: "Gateway", version: gatewayVersion },
    { label: "UI", version: uiVersion },
    { label: "Fold", version: foldVersion },
    { label: "Voice", version: voiceVersion },
    { label: "Search", version: searchVersion },
  ];

  return (
    <div className="space-y-6">

    {/* Branding */}
    <div className="bg-card border border-border rounded-xl p-4 sm:p-6 space-y-4 sm:space-y-5">
      <BrandingSettingsForm />
    </div>

    <div className="bg-card border border-border rounded-xl p-4 sm:p-6 space-y-3 sm:space-y-4">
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

    <div className="bg-card border border-border rounded-xl p-4 sm:p-6 space-y-3 sm:space-y-5">
      <div>
        <h2 className="text-base font-semibold text-foreground mb-0.5">Advanced</h2>
        <p className="text-xs text-muted-foreground">Advanced options, proceed with caution.</p>
      </div>

      <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center sm:gap-3 sm:flex-wrap">
        <button
          onClick={() => setDevMode(!devMode)}
          className={`flex items-center justify-center gap-2 px-3 sm:px-4 py-2 sm:py-2.5 rounded-lg border text-xs sm:text-sm font-medium transition-colors ${
            devMode
              ? "border-primary bg-primary/10 text-primary"
              : "border-border text-muted-foreground hover:text-foreground hover:bg-accent"
          }`}
        >
          <Code className="w-4 h-4 shrink-0" />
          <span className="truncate">Advanced: {devMode ? "On" : "Off"}</span>
        </button>
        {DEVELOPMENT_ENABLED && (
          <button
            onClick={() => setDevelopmentMode(!developmentMode)}
            className={`flex items-center justify-center gap-2 px-3 sm:px-4 py-2 sm:py-2.5 rounded-lg border text-xs sm:text-sm font-medium transition-colors ${
              developmentMode
                ? "border-primary bg-primary/10 text-primary"
                : "border-border text-muted-foreground hover:text-foreground hover:bg-accent"
            }`}
          >
            <Code className="w-4 h-4 shrink-0" />
            <span className="truncate">Dev: {developmentMode ? "On" : "Off"}</span>
          </button>
        )}
        <button
          onClick={() => {
            if (flushState === "flushing") return;
            setFlushState("flushing");
            gateway
              ?.request("models.flushCaches", {})
              .catch(() => {})
              .finally(() => {
                setFlushState("done");
                setTimeout(() => setFlushState("idle"), 2500);
              });
          }}
          className="sm:ml-auto flex items-center justify-center gap-2 px-3 sm:px-4 py-2 sm:py-2.5 rounded-lg border border-border text-xs sm:text-sm font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          title="Flush all model & provider caches (auth, catalogue, pricing). No restart — re-reads from disk on the next request."
        >
          {flushState === "flushing" ? (
            <Loader2 className="w-4 h-4 shrink-0 animate-spin" />
          ) : (
            <DatabaseZap className="w-4 h-4 shrink-0" />
          )}
          <span className="truncate">{flushState === "done" ? "Flushed" : "Flush Caches"}</span>
        </button>
        <button
          disabled={restarting}
          onClick={() => setShowRestartModal(true)}
          className="col-span-2 sm:col-span-1 flex items-center justify-center gap-2 px-3 sm:px-4 py-2 sm:py-2.5 rounded-lg border border-destructive bg-destructive text-xs sm:text-sm font-medium text-destructive-foreground hover:bg-destructive/90 transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
          title="Restart gateway"
        >
          <RotateCw className={`w-4 h-4 shrink-0 ${restarting ? "animate-spin" : ""}`} />
          <span className="truncate">{restarting ? "Restarting…" : "Restart Gateway"}</span>
        </button>
      </div>
    </div>

    {devMode && (
      <div className="bg-card border border-border rounded-xl p-6 space-y-5">
        <SectionHeader
          title="System Versions"
          description={
            <>
              Component versions for the running instance.
              {buildCommit && (
                <span className="ml-1 font-mono">
                  Build {buildCommit}{buildTime ? ` (${formatDateTime(buildTime)})` : ""}
                </span>
              )}
            </>
          }
        />
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {versionRows.map(({ label, version }) => (
            <Metric
              key={label}
              label={label}
              value={version ? `v${version}` : <span className="text-muted-foreground italic font-sans text-xs">Not available</span>}
              tone={version ? "mono" : "muted"}
            />
          ))}
        </div>
      </div>
    )}

    {showRestartModal && (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
        onClick={() => setShowRestartModal(false)}
      >
        <div
          className="bg-card border border-destructive/50 rounded-xl p-6 max-w-md mx-4 shadow-xl"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center gap-2 mb-3">
            <RotateCw className="w-5 h-5 text-destructive" />
            <h3 className="text-sm font-semibold text-foreground">Restart the gateway?</h3>
          </div>
          <p className="text-sm text-muted-foreground mb-2">
            This is a <span className="font-medium text-foreground">light restart</span>. It
            restarts the gateway process so it reconnects and reloads its configuration. The UI
            will briefly disconnect and reconnect on its own, and chats resume once it is back. It
            should not take too long.
          </p>
          <p className="text-sm text-muted-foreground mb-4">
            It is much quicker than a full restart, which is what a platform update or support
            intervention performs (rebuilding the instance and restarting every service). Use this
            when you just need the gateway to pick up a config change or clear a transient glitch.
          </p>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowRestartModal(false)}
              className="px-3 py-1.5 text-sm rounded-lg border border-border hover:bg-muted transition-colors"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                setShowRestartModal(false);
                // No reload -- the ConnectionManager overlay covers the
                // reconnect; reloading here flashed the page white. The trigger
                // button shows the restarting spinner until the socket is back.
                restart();
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-full bg-destructive text-destructive-foreground hover:bg-destructive/90 transition-colors"
            >
              <RotateCw className="w-3.5 h-3.5" />
              Continue
            </button>
          </div>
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
    <div className="space-y-4 sm:space-y-6">
      <div className="bg-card border border-border rounded-xl p-4 sm:p-6 space-y-3 sm:space-y-5">
        <div>
          <h2 className="text-base font-semibold text-foreground mb-0.5">Theme</h2>
          <p className="text-xs text-muted-foreground">Choose how the interface looks.</p>
        </div>

        {/* 3-up grid on mobile so the tiles fill the row width;
            reverts to inline flex on sm+. Each tile has a preview swatch
            stacked above the label for clearer visual differentiation. */}
        <div className="grid grid-cols-3 gap-2 sm:flex sm:gap-3">
          {themeOptions.map(({ value, label, icon: Icon }) => {
            const active = theme === value;
            const swatch =
              value === "light"
                ? "bg-white border-neutral-200"
                : value === "dark"
                  ? "bg-neutral-900 border-neutral-700"
                  : "bg-gradient-to-br from-white via-neutral-300 to-neutral-900 border-neutral-400";
            return (
              <button
                key={value}
                onClick={() => setTheme(value)}
                className={`flex flex-col items-center gap-2 p-3 sm:flex-row sm:gap-2 sm:px-4 sm:py-2.5 rounded-lg border text-sm font-medium transition-colors ${
                  active
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-border text-muted-foreground hover:text-foreground hover:bg-accent"
                }`}
              >
                {/* Mini swatch — only renders on mobile where each tile
                    has vertical room. Desktop keeps the existing icon-then-
                    label inline pill. */}
                <div className={`sm:hidden w-full aspect-[5/3] rounded-md border ${swatch}`} />
                <div className="flex items-center gap-1.5">
                  <Icon className="w-4 h-4" />
                  {label}
                </div>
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

type MetricTone = "default" | "muted" | "danger" | "mono";

function Metric({
  label,
  value,
  tone = "default",
  fullWidth = false,
  className = "",
}: {
  label: string;
  value: React.ReactNode;
  tone?: MetricTone;
  fullWidth?: boolean;
  className?: string;
}) {
  const valueTone =
    tone === "danger"
      ? "text-destructive"
      : tone === "muted"
        ? "text-muted-foreground"
        : "text-foreground";
  const mono = tone === "mono" ? "font-mono" : "";
  return (
    <div className={`rounded-lg border border-border bg-card px-3 py-2.5 ${fullWidth ? "sm:col-span-full" : ""} ${className}`}>
      <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className={`text-sm font-medium mt-0.5 break-all ${valueTone} ${mono}`}>{value}</div>
    </div>
  );
}

type StatusTone = "ok" | "warn" | "bad" | "unknown";

function StatusPill({ tone, label }: { tone: StatusTone; label: string }) {
  const styles: Record<StatusTone, { dot: string; bg: string; text: string }> = {
    ok: { dot: "bg-[hsl(var(--status-running))]", bg: "bg-[hsl(var(--status-running)/0.10)]", text: "text-[hsl(var(--status-running))]" },
    warn: { dot: "bg-amber-500", bg: "bg-amber-500/10", text: "text-amber-600" },
    bad: { dot: "bg-destructive", bg: "bg-destructive/10", text: "text-destructive" },
    unknown: { dot: "bg-muted-foreground", bg: "bg-muted", text: "text-muted-foreground" },
  };
  const s = styles[tone];
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${s.bg} ${s.text}`}>
      <span className={`inline-block w-1.5 h-1.5 rounded-full ${s.dot}`} />
      {label}
    </span>
  );
}

function SessionsByAgent({ byAgent }: { byAgent: Record<string, number> }) {
  const entries = Object.entries(byAgent).sort((a, b) => b[1] - a[1]);
  const [expanded, setExpanded] = useState(false);
  const collapsedLimit = 6;
  const visible = expanded ? entries : entries.slice(0, collapsedLimit);
  const max = entries[0]?.[1] ?? 1;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
          Sessions By Agent
        </div>
        {entries.length > collapsedLimit && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-xs text-muted-foreground hover:text-foreground transition-colors"
          >
            {expanded ? "Show less" : `Show all ${entries.length}`}
          </button>
        )}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
        {visible.map(([agent, count]) => {
          const pct = Math.max(4, Math.round((count / max) * 100));
          return (
            <div key={agent} className="relative rounded-md border border-border bg-card overflow-hidden">
              <div
                className="absolute inset-y-0 left-0 bg-[hsl(var(--brand-icon)/0.10)]"
                style={{ width: `${pct}%` }}
                aria-hidden
              />
              <div className="relative flex items-center justify-between gap-2 px-2.5 py-1.5">
                <span className="text-xs font-medium text-foreground truncate">{agent}</span>
                <span className="text-xs font-mono tabular-nums text-muted-foreground shrink-0">{count}</span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SectionHeader({
  title,
  description,
  status,
}: {
  title: string;
  description?: React.ReactNode;
  status?: { tone: StatusTone; label: string };
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <h2 className="text-base font-semibold text-foreground mb-0.5">{title}</h2>
        {description && (
          <p className="text-xs text-muted-foreground">{description}</p>
        )}
      </div>
      {status && <div className="shrink-0 pt-0.5"><StatusPill tone={status.tone} label={status.label} /></div>}
    </div>
  );
}
