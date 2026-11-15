import { useCallback, useEffect, useMemo, useState } from "react";
import { useTheme } from "next-themes";
import { useDevMode } from "@/contexts/DevModeContext";
import { useDevelopmentMode } from "@/contexts/DevelopmentModeContext";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import PageShell from "@/components/PageShell";
import PageHeader, { type PageHeaderProps } from "@/components/PageHeader";
import { Binary, Bug, Globe, Plug, Scale } from "lucide-react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useJobsApi, type SearchIndexerStatus, type SearchIndexerReindexResult, type SessionIndexStats, type SessionIndexReindexResult } from "@/gateway/jobsApi";
import { ProvidersHeaderActions, ProvidersSection } from "@/components/settings/ProvidersSection";
import { MemoryAccountsSection } from "@/components/memory-providers/MemoryAccountsSection";
import { ProviderAddButton, ProviderAddTriggerProvider, useAccountCount } from "@/components/settings/provider-add-trigger";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { RoutingSection } from "@/components/settings/RoutingSection";
import { MemoryModelsSection } from "@/components/settings/MemoryModelsSection";
import { DecisionModelsSection } from "@/components/settings/DecisionModelsSection";
import { ProviderStatusBar } from "@/components/settings/ProviderStatusBar";
import { DevelopmentTestingSection } from "@/components/settings/DevelopmentTestingSection";
import {
  settingsTabLabel,
  type SettingsTab,
} from "@/components/settings/settings-tabs";
import {
  RunMetric,
  SessionsByAgent,
  StatusPill,
  describeRun,
} from "@/components/settings/section-parts";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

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
    "Admin: installation configuration as pages under /admin (Site, Maintenance, Accounts, Agent " +
    "Models, Decision Models, Image Models, Embedding Models, Voice Models, Chat Index and Development Testing). The on-screen markers name " +
    "the active page. Most settings map to runtime config or dedicated tools.",
  panel: {
    autoOpen: true,
    intro: "Player One can help you with admin, just ask here.",
    placeholder: "Ask about admin…",
  },
});

// Tab-level definitions for the tabs whose content lives in this file (Site
// and Search). Models and Accounts publish their own from their section
// components. Each overrides SETTINGS_ASSIST while its tab is active; the Site
// def keeps the auto-open greeter because Site is the default landing tab.
const SITE_ASSIST_DEF = defineAssist({
  id: "admin-site",
  title: "Branding",
  coverage: {
    level: "partial",
    notes:
      "Branding and the workspace name are editable through config; the Advanced/Development toggles " +
      "and Restart Runtime are operator actions, and the version display is read-only.",
  },
  summary:
    "Admin → Branding: installation branding (name, description, display logo, app icon), the workspace user name, the " +
    "Advanced and Development toggles, a Flush Caches button (clears model/provider caches, no " +
    "restart), a light Restart Runtime, and read-only component versions.",
  skills: ["ui-site"],
  panel: {
    autoOpen: true,
    intro: "Player One can help you with admin, just ask here.",
    placeholder: "Ask about admin…",
    title: "Branding",
  },
  prompts: [
    {
      id: "update-branding",
      label: "Update my branding",
      mode: "draft",
      prompt:
        "Help me update my installation branding -- the name, description, logo and app icon. Tell me exactly " +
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
// deployed instances, so it stays reachable there. Development Testing exposes
// internal controls and stays behind both the runtime Development toggle and
// the VITE_ENABLE_DEVELOPMENT build gate.

/**
 * The title block for each Admin page this surface renders. Same shape as every
 * other page: tabs (where a page has them) at the top, then title and
 * description, then the body.
 */
const PAGE_PROMPTS: Partial<Record<SettingsTab, string>> = {
  Branding: "Explain the Branding page: where the name, logo and app icon actually show up, who sees them, and what the theme changes.",
  Providers: "Explain accounts: what connecting one gives my agents, how account order decides which is tried first, and where the keys are kept.",
  Models: "Explain agent models: which model answers by default, what happens when it cannot, and how I change that.",
  Memory: "Explain embedding models: what an embedding model does, how the ones I can pick differ, and when I would change mine.",
  Decision: "Explain decision models: what the decide tool asks them, when an agent or a flow would use one instead of reasoning itself, and which one my installation uses.",
  Search: "Explain the chat index: what it makes searchable, and when I would rebuild it.",
};

const PAGE_HEADERS: Record<SettingsTab, { icon: typeof Globe; title: string; description: string }> = {
  Branding: {
    icon: Globe,
    title: "Branding",
    description: "How this installation looks: its name, logo and app icon, the theme, and the name you go by in the workspace.",
  },
  Providers: {
    icon: Plug,
    title: "Accounts",
    description: "Connect an account with each AI provider and choose what it is used for. Keys are stored in the encrypted vault; account order decides which is tried first.",
  },
  Models: {
    icon: Plug,
    title: "Agent Models",
    description: "Model routing for agents.",
  },
  Memory: {
    icon: Binary,
    title: "Embedding Models",
    description: "The models that turn text into embeddings, lists of numbers that let text be compared by meaning, in the order they are tried.",
  },
  Decision: {
    icon: Scale,
    title: "Decision Models",
    description: "The models the decide tool asks typed questions with, answered with probabilities, in the order they are tried when a call names none.",
  },
  Search: {
    icon: Globe,
    title: "Chat Index",
    description: "Your chat list and what your agents can search through, with the controls to rebuild either.",
  },
  "Development Testing": {
    icon: Bug,
    title: "Development Testing",
    description: "Internal test surfaces, including disk-health simulation for exercising the low-disk safeguard.",
  },
};

/**
 * The page header. On the Accounts page the title carries the count in
 * brackets, "Accounts (17)", so the list below needs no heading of its own. It
 * sits inside ProviderAddTriggerProvider, which is where the section reports
 * the count, so the title and the list never disagree.
 */
function SettingsPageHeader({ showAccountCount, title, ...props }: PageHeaderProps & { showAccountCount: boolean }) {
  const accountCount = useAccountCount();
  return <PageHeader {...props} title={showAccountCount && accountCount !== null ? `${title} (${accountCount})` : title} />;
}

/** A stable assist id per page, derived from its tab key. */
function settingsTabSlugFor(tab: SettingsTab): string {
  return tab.toLowerCase().replace(/\s+/g, "-");
}

export interface SettingsSurfaceProps {
  /** Which Admin page to render. Supplied by the route, not by a tab bar. */
  tab: SettingsTab;
}

export default function Settings({ tab: activeTab }: SettingsSurfaceProps) {
  // Development mode reveals Development Testing and the Development sidebar
  // items. Persisted in a cookie via DevelopmentModeContext; toggled
  // in Settings → Site. Search uses the separate Advanced flag.
  const { developmentMode } = useDevelopmentMode();
  const { devMode } = useDevMode();
  const gateway = useGateway();
  const jobsApi = useJobsApi();
  const { status } = useGatewayStatus();
  // Site assist: register the page definition (auto-opens the greeter panel).
  useAssistDefinition(SETTINGS_ASSIST, "page");
  // ...and a tab-level definition for the page in view, so the panel heads
  // itself with the page's own name. Without one, a page whose body has no
  // definition of its own (Runtime) fell back to the page def and the panel
  // read "Admin Chat" whatever you were looking at. Site keeps its richer
  // hand-written definition; the rest are built from the page header, which is
  // already the single source for each page's title and description.
  const tabAssist = useMemo(
    () => (activeTab === "Branding" ? SITE_ASSIST_DEF : defineAssist({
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
  const [sessionIndexStats, setSessionIndexStats] = useState<SessionIndexStats | null>(null);
  const [sessionIndexLoading, setSessionIndexLoading] = useState(false);
  const [sessionReindexing, setSessionReindexing] = useState(false);
  const [sessionReindexResult, setSessionReindexResult] = useState<SessionIndexReindexResult | null>(null);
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
  }, [status, loadSearchStatus, loadSessionIndexStats]);

  const latestRun = searchStatus?.runs?.latest;
  const documentsByType = Object.entries(searchStatus?.documents?.byType ?? {});
  const recentRuns = searchStatus?.runs?.recent ?? [];
  const header = PAGE_HEADERS[activeTab];

  return (
    <ProviderAddTriggerProvider>
    <PageShell
      pageHeader={(
        <SettingsPageHeader
          showAccountCount={activeTab === "Providers"}
          icon={header.icon}
          title={header.title}
          description={header.description}
          // Providers is the exception: its assistant affordance is the
          // routing button in the row under the description, so a second
          // pill up here would be two ways to open the same panel.
          titleAction={activeTab !== "Providers" && PAGE_PROMPTS[activeTab] ? (
            <AssistExplainButton
              prompt={PAGE_PROMPTS[activeTab]!}
              title={`Help with ${header.title}`}
            />
          ) : undefined}
          underDescription={activeTab === "Providers" ? <ProvidersHeaderActions /> : undefined}
          actions={activeTab === "Providers" ? <ProviderAddButton /> : undefined}
        />
      )}
    >
      {/* data-assist-surface: the site-assist fallback marker -- the panel
          scans visible markers at send time so the agent knows which tab the
          operator is on even when the tab has no assist definition. */}
      <div className="space-y-6" data-assist-surface={`Admin › ${settingsTabLabel(activeTab)}`}>

        {activeTab === "Providers" ? (
          <div className="space-y-6">
            <ProviderStatusBar />
            {/* Provider connection + order live in the providers store (the
                ProvidersSection card order). The old auth-profile ordering
                section was removed -- provider/account order is set here now. */}
            <ProvidersSection />
            <MemoryAccountsSection />
          </div>
        ) : null}

        {activeTab === "Models" ? (
          <RoutingSection />
        ) : null}

        {activeTab === "Memory" ? <MemoryModelsSection /> : null}

        {activeTab === "Decision" ? <DecisionModelsSection /> : null}

        {activeTab === "Development Testing" ? (
          <DevelopmentTestingSection />
        ) : null}



      </div>
    </PageShell>
    </ProviderAddTriggerProvider>
  );
}
