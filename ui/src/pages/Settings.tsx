import { useMemo, type ReactNode } from "react";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { Binary, Bug, Globe, Plug, Scale } from "lucide-react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import {
  settingsTabLabel,
  type SettingsTab,
} from "@/components/settings/settings-tabs";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

// Page-level site-assist definition. autoOpen brings the panel up in its
// greeter state when the operator lands anywhere in Settings (no session, no
// chat runtime until they engage). Tab-level definitions override this one
// while their page is active.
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
    intro: "Arc can help you with admin, just ask here.",
    placeholder: "Ask about admin…",
  },
});

// Tabs hidden from the visible tab bar by default. The full `settingsTabs`
// list is still used for URL → tab resolution so saved deep links like
// `/admin/search` still resolve their content; we just don't render the
// chip in the bar by default.
//
// Search exposes power-user diagnostics and is revealed by the Advanced flag
// (Admin → Runtime). That flag is always available, including on
// deployed instances, so it stays reachable there. Development Testing exposes
// internal controls and stays behind both the runtime Development toggle and
// the VITE_ENABLE_DEVELOPMENT build gate.

/**
 * The title block for each Admin page this surface renders. Same shape as every
 * other page: tabs (where a page has them) at the top, then title and
 * description, then the body.
 */
const PAGE_PROMPTS: Partial<Record<SettingsTab, string>> = {
  Branding: "Explain the Branding page: where the name, description, logo and app icon actually show up, and who sees them.",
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
    description: "How this installation looks to everyone: its name, description, logo and app icon.",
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
    description: "Internal test surfaces: what this screen reports about its viewport, and disk-health simulation for exercising the low-disk safeguard.",
  },
};

/** A stable assist id per page, derived from its tab key. */
function settingsTabSlugFor(tab: SettingsTab): string {
  return tab.toLowerCase().replace(/\s+/g, "-");
}

export interface SettingsSurfaceProps {
  /** Which Admin page to render. Supplied by the route, not by a tab bar. */
  tab: SettingsTab;
  /** This route's body. Kept out of Settings.tsx so each Admin route only bundles its own tab. */
  children?: ReactNode;
  /** Optional title node (e.g. Accounts carries its live count in brackets). */
  title?: ReactNode;
  /** Optional row beneath the page description. */
  underDescription?: ReactNode;
  /** Optional right-aligned header actions. */
  actions?: ReactNode;
}

export default function Settings({
  tab: activeTab,
  children,
  title,
  underDescription,
  actions,
}: SettingsSurfaceProps) {
  // Site assist: register the page definition (auto-opens the greeter panel).
  useAssistDefinition(SETTINGS_ASSIST, "page");
  // ...and a tab-level definition for the page in view, so the panel heads
  // itself with the page's own name. Without one, a page whose body has no
  // definition of its own fell back to the page def and the panel read "Admin
  // Chat" whatever you were looking at. Each is built from the page header,
  // which is already the single source for each page's title and description.
  // (Branding and the Chat Index are pages of their own, AdminSite and
  // AdminSearch, with their own definitions and their own index reads.)
  const tabAssist = useMemo(
    () => defineAssist({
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
    }),
    [activeTab],
  );
  useAssistDefinition(tabAssist, "tab");
  const header = PAGE_HEADERS[activeTab];

  return (
    <PageShell
      pageHeader={(
        <PageHeader
          icon={header.icon}
          title={title ?? header.title}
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
          underDescription={underDescription}
          actions={actions}
        />
      )}
    >
      {/* data-assist-surface: the site-assist fallback marker -- the panel
          scans visible markers at send time so the agent knows which tab the
          operator is on even when the tab has no assist definition. */}
      <div className="space-y-6" data-assist-surface={`Admin › ${settingsTabLabel(activeTab)}`}>
        {children}
      </div>
    </PageShell>
  );
}
