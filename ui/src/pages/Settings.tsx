import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTheme } from "next-themes";
import { Loader2, Sun, Moon, Monitor, Code, RotateCw, DatabaseZap } from "lucide-react";
import { useDevMode } from "@/contexts/DevModeContext";
import { DEVELOPMENT_ENABLED, useDevelopmentMode } from "@/contexts/DevelopmentModeContext";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { Bug, Globe, Image as ImageIcon, Mic, Plug, Wrench } from "lucide-react";
import { BrandingSettingsForm } from "@/components/branding/BrandingSettingsForm";
import { loadConfig, saveConfig, defaultConfig } from "@/gateway/settings";
import { useGateway, useGatewayStatus, useServerInfo } from "@/gateway/hooks";
import { useJobsApi, type SearchIndexerStatus, type SearchIndexerReindexResult, type SessionIndexStats, type SessionIndexReindexResult } from "@/gateway/jobsApi";
import { useAgentList } from "@/monitors/hooks";
import { ConnectionStatus } from "@/components/setup/ConnectionStatus";
import { ProvidersHeaderActions, ProvidersSection } from "@/components/settings/ProvidersSection";
import { ModelsMovedShortcut } from "@/components/settings/ModelsSection";
import { RoutingSection } from "@/components/settings/RoutingSection";
import { ImagesSection } from "@/components/settings/ImagesSection";
import { ProviderStatusBar } from "@/components/settings/ProviderStatusBar";
import { VoiceSettingsSection } from "@/components/settings/VoiceSettingsSection";
import { VoiceHealthSection } from "@/components/settings/VoiceHealthSection";
import { DevelopmentTestingSection } from "@/components/settings/DevelopmentTestingSection";
import {
  settingsTabLabel,
  type SettingsTab,
} from "@/components/settings/settings-tabs";
import {
  Metric,
  RunMetric,
  SectionHeader,
  SessionsByAgent,
  StatusPill,
  describeRun,
  formatDateTime,
} from "@/components/settings/section-parts";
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

// Page-level site-assist definition. autoOpen brings the panel up in its
// greeter state when the operator lands anywhere in Settings (no session, no
// chat runtime until they engage). Tab-level definitions (e.g. the Models
// sub-tabs in RoutingSection) override this one while their tab is active.
const SETTINGS_ASSIST = defineAssist({
  id: "admin",
  title: "Admin",
  coverage: {
    level: "info",
    notes:
      "The Models tab has dedicated coverage; other tabs rely on general platform knowledge and tools.",
  },
  summary:
    "Admin: instance configuration as pages under /admin (Site, Maintenance, Providers, Agent " +
    "Models, Image Models, Voice, Search Index and Development Testing). The on-screen markers name " +
    "the active page. Most settings map to gateway config or dedicated tools.",
  panel: {
    autoOpen: true,
    intro: "Easy can help you with admin, just ask here.",
    placeholder: "Ask about admin…",
  },
});

// Tab-level definitions for the tabs whose content lives in this file (Site
// and Search). Models/Providers/Voice publish their own from their section
// components. Each overrides SETTINGS_ASSIST while its tab is active; the Site
// def keeps the auto-open greeter because Site is the default landing tab.
const SITE_ASSIST_DEF = defineAssist({
  id: "admin-site",
  title: "Branding",
  coverage: {
    level: "partial",
    notes:
      "Branding and the workspace name are editable through config; the Advanced/Development toggles " +
      "and Restart Gateway are operator actions, and the version display is read-only.",
  },
  summary:
    "Admin → Branding: instance branding (name, logo, accent colour), the workspace user name, the " +
    "Advanced and Development toggles, a Flush Caches button (clears model/provider caches, no " +
    "restart), a light Restart Gateway, and read-only component versions.",
  skills: ["ui-site"],
  panel: {
    autoOpen: true,
    intro: "Easy can help you with admin, just ask here.",
    placeholder: "Ask about admin…",
    title: "Branding",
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


// Tabs hidden from the visible tab bar by default. The full `settingsTabs`
// list is still used for URL → tab resolution so saved deep links like
// `/admin/search` still resolve their content; we just don't render the
// chip in the bar by default.
//
// Search exposes power-user diagnostics and is revealed by the Advanced flag
// (Settings → Site → Advanced). That flag is always available, including on
// deployed instances, so it stays reachable there. Gateway and Development Testing expose
// internal controls and stay behind both the runtime Development toggle and
// the VITE_ENABLE_DEVELOPMENT build gate.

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

/**
 * The title block for each Admin page this surface renders. Same shape as every
 * other page: tabs (where a page has them) at the top, then title and
 * description, then the body.
 */
const PAGE_HEADERS: Record<SettingsTab, { icon: typeof Globe; title: string; description: string }> = {
  Site: {
    icon: Globe,
    title: "Branding",
    description: "How this instance looks: its name, logo and accent colour, the theme, and the name you go by in the workspace.",
  },
  Maintenance: {
    icon: Wrench,
    title: "Gateway",
    description: "The running gateway: connection details, live status, the Advanced and Development toggles, cache flush, restart, and component versions.",
  },
  Providers: {
    icon: Plug,
    title: "Providers",
    description: "Connect AI providers and manage their accounts. Keys are stored in the encrypted vault; account order decides which is tried first.",
  },
  Models: {
    icon: Plug,
    title: "Agent Models",
    description: "Model routing for agents.",
  },
  Images: {
    icon: ImageIcon,
    title: "Image Models",
    description: "The model used for image generation, separate from the agent model chain.",
  },
  Voice: {
    icon: Mic,
    title: "Voice",
    description: "Voice health and the default voice assignments. A specific agent's voice lives on that agent's page.",
  },
  Search: {
    icon: Globe,
    title: "Search Index",
    description: "Index diagnostics.",
  },
  "Development Testing": {
    icon: Bug,
    title: "Development Testing",
    description: "Internal test surfaces, including disk-health simulation for exercising the low-disk safeguard.",
  },
};

/** A stable assist id per page, derived from its tab key. */
function settingsTabSlugFor(tab: SettingsTab): string {
  return tab.toLowerCase().replace(/\s+/g, "-");
}

export interface SettingsSurfaceProps {
  /** Which Admin page to render. Supplied by the route, not by a tab bar. */
  tab: SettingsTab;
}

export default function Settings({ tab: activeTab }: SettingsSurfaceProps) {
  // Development mode reveals Gateway, Development Testing and the Development
  // sidebar items. Persisted in a cookie via DevelopmentModeContext; toggled
  // in Settings → Site. Search uses the separate Advanced flag.
  const { developmentMode } = useDevelopmentMode();
  const { devMode } = useDevMode();
  const gateway = useGateway();
  const jobsApi = useJobsApi();
  const { status, error } = useGatewayStatus();
  const serverInfo = useServerInfo();
  const agents = useAgentList();
  const { restarting, restart } = useGatewayRestart();
  const [form, setForm] = useState<GatewayConfig>(loadConfig);
  // Site assist: register the page definition (auto-opens the greeter panel).
  useAssistDefinition(SETTINGS_ASSIST, "page");
  // ...and a tab-level definition for the page in view, so the panel heads
  // itself with the page's own name. Without one, a page whose body has no
  // definition of its own (Gateway) fell back to the page def and the panel
  // read "Admin Chat" whatever you were looking at. Site keeps its richer
  // hand-written definition; the rest are built from the page header, which is
  // already the single source for each page's title and description.
  const tabAssist = useMemo(
    () => (activeTab === "Site" ? SITE_ASSIST_DEF : defineAssist({
      id: `admin-${settingsTabSlugFor(activeTab)}`,
      title: PAGE_HEADERS[activeTab].title,
      coverage: {
        level: "info",
        notes: "General platform knowledge and tools; this page has no dedicated coverage.",
      },
      summary: `Admin → ${PAGE_HEADERS[activeTab].title}: ${PAGE_HEADERS[activeTab].description}`,
      panel: {
        autoOpen: true,
        title: PAGE_HEADERS[activeTab].title,
        placeholder: "Ask about admin…",
      },
    })),
    [activeTab],
  );
  useAssistDefinition(tabAssist, "tab");
  const [searchStatus, setSearchStatus] = useState<SearchIndexerStatus | null>(null);
  const [searchStatusLoading, setSearchStatusLoading] = useState(false);
  const [reindexing, setReindexing] = useState(false);
  const [reindexResult, setReindexResult] = useState<SearchIndexerReindexResult | null>(null);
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

  useEffect(() => {
    if (status !== "connected") return;
    void loadSearchStatus();
    void loadSessionIndexStats();
    // ping is still called -- we need the build commit/builtAt for the Site
    // panel below the version block; the `version` field is now ignored
    // (centralised through `getComponentVersions` instead).
    void jobsApi.ping().then((r) => setPluginBuild(r?.build ?? null));
    void jobsApi.getComponentVersions().then(setComponentVersions).catch(() => {});
  }, [status, loadSearchStatus, loadSessionIndexStats, jobsApi]);

  const inputCls = "w-full bg-input border border-border rounded-lg px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:ring-1 focus:ring-ring";
  const latestRun = searchStatus?.runs?.latest;
  const documentsByType = Object.entries(searchStatus?.documents?.byType ?? {});
  const recentRuns = searchStatus?.runs?.recent ?? [];
  const header = PAGE_HEADERS[activeTab];

  return (
    <PageShell
      pageHeader={(
        <PageHeader
          icon={header.icon}
          title={header.title}
          description={header.description}
          actions={activeTab === "Providers" ? <ProvidersHeaderActions /> : undefined}
        />
      )}
    >
      {/* data-assist-surface: the site-assist fallback marker -- the panel
          scans visible markers at send time so the agent knows which tab the
          operator is on even when the tab has no assist definition. */}
      <div className="space-y-6" data-assist-surface={`Admin › ${settingsTabLabel(activeTab)}`}>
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
            <div className="border-t border-border" />
            <AppearanceSection />
          </>
        ) : null}

        {activeTab === "Maintenance" ? (
            <div className="space-y-5">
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

            </div>
        ) : null}

        {activeTab === "Maintenance" ? <div className="border-t border-border" /> : null}

        {activeTab === "Maintenance" ? (
          <AdvancedControls
            uiVersion={UI_VERSION}
            gatewayVersion={componentVersions.gateway ?? serverInfo?.version}
            buildCommit={pluginBuild && pluginBuild.commit !== "unknown" ? pluginBuild.commit : undefined}
            buildTime={pluginBuild?.builtAt}
            foldVersion={componentVersions.fold}
            voiceVersion={componentVersions.voice}
            searchVersion={componentVersions.search}
          />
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

        {activeTab === "Development Testing" ? (
          <DevelopmentTestingSection />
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

/**
 * The Advanced controls: the Advanced and Development toggles, Flush Caches and
 * the single Restart Gateway in the app. Lives on Maintenance rather than Site
 * -- Site is what the instance looks like, Maintenance is what you do to it.
 */
function AdvancedControls({
  uiVersion,
  gatewayVersion,
  buildCommit,
  buildTime,
  foldVersion,
  voiceVersion,
  searchVersion,
}: SiteSectionProps) {
  const { devMode, setDevMode } = useDevMode();
  const { developmentMode, setDevelopmentMode } = useDevelopmentMode();
  const gateway = useGateway();
  const { restarting, restart } = useGatewayRestart();
  const [showRestartModal, setShowRestartModal] = useState(false);
  const [flushState, setFlushState] = useState<"idle" | "flushing" | "done">("idle");

  const versionRows: Array<{ label: string; version?: string | null }> = [
    { label: "Gateway", version: gatewayVersion },
    { label: "UI", version: uiVersion },
    { label: "Fold", version: foldVersion },
    { label: "Voice", version: voiceVersion },
    { label: "Search", version: searchVersion },
  ];

  return (
    <>
    {devMode && (
      <div className="space-y-5">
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

    <div className="border-t border-border" />

    <div className="space-y-3 sm:space-y-5">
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
    </>
  );
}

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
    <div className="space-y-4 sm:space-y-5">
      <BrandingSettingsForm />
    </div>

    <div className="border-t border-border" />

    <div className="space-y-3 sm:space-y-4">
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
