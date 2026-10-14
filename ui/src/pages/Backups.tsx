import { useMemo, type ComponentType } from "react";
import { useNavigate } from "react-router-dom";
import { Archive, MoreHorizontal } from "lucide-react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { useTabRoute } from "@/lib/tab-routes";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import AgentExportPanel from "./backups/AgentExportPanel";
import AuditPanel from "./backups/AuditPanel";
import BackupTab from "./backups/BackupTab";
import ChatsPanel from "./backups/ChatsPanel";
import ContactsPanel from "./backups/ContactsPanel";
import FlowsJobsPanel from "./backups/FlowsJobsPanel";
import MemorySpacesPanel from "./backups/MemorySpacesPanel";
import ProjectsPanel from "./backups/ProjectsPanel";
import RestoreTab from "./backups/restore/RestoreTab";
import ScheduledTasksPanel from "./backups/ScheduledTasksPanel";
import { SectionFrame } from "./backups/SectionFrame";
import SharedSkillsPanel from "./backups/SharedSkillsPanel";
import WorkspacesPanel from "./backups/WorkspacesPanel";
import {
  BACKUPS_BASE_PATH,
  BACKUPS_ROUTES,
  BACKUPS_ROUTE_DESCRIPTIONS,
  BACKUPS_ROUTE_LABELS,
  BACKUPS_ROUTE_SLUGS,
  BACKUPS_SECTIONS,
  BACKUPS_TABS,
  CHOSEN_ITEMS_DESCRIPTION,
  CHOSEN_ITEMS_LABEL,
  CHOSEN_ITEMS_PATH,
  CHOSEN_ITEMS_SEGMENT,
  EVERYTHING_LABEL,
  isBackupsSection,
  type BackupsRoute,
  type BackupsSection,
} from "./backups/sections";

const BACKUPS_ASSIST_DEF = defineAssist({
  id: "backups",
  title: "Backups",
  coverage: {
    level: "info",
    notes:
      "The operator presses every button (backup, move code, passphrase, restore, Go live) behind their password. " +
      "The assistant explains, reads the state with the read-only backup_status tool and links to the exact tab or import.",
  },
  summary:
    "Backups: the Backup tab prepares one backup of the whole instance. Back up now offers two choices, Download a " +
    "backup or Move to another Player One by code; choosing one shows only that way, Change goes back, and Past backups " +
    "are listed, folded, below. The Restore tab pulls one by code or takes dropped files, restarts Player One once and arrives " +
    "paused until Go live. The Log tab lists what was backed up, restored, moved or deleted. The ... menu holds " +
    "Back up or restore everything (the way back to the tabs), the per-type sections and Import chosen items (the " +
    "merge into an instance in use); an open section shows as its own tab. The backup-router skill holds the detail.",
  skills: ["ui-backups"],
  panel: {
    autoOpen: true,
    title: "Backups",
    placeholder: "Ask about backing up or restoring…",
  },
  prompts: [
    {
      id: "move-to-new-player-one",
      label: "Move to a new Player One",
      prompt: "I want to move everything to a new Player One instance. Which way should I use, and what do I do on each side?",
    },
    {
      id: "keep-a-copy",
      label: "Keep a copy",
      prompt: "How do I download a backup of everything to keep, and should I include secrets?",
    },
  ],
});

const SECTION_PANELS: Record<BackupsSection, ComponentType> = {
  projects: ProjectsPanel,
  agents: AgentExportPanel,
  skills: SharedSkillsPanel,
  flowsJobs: FlowsJobsPanel,
  workspaces: WorkspacesPanel,
  memorySpaces: MemorySpacesPanel,
  scheduledTasks: ScheduledTasksPanel,
  contacts: ContactsPanel,
  chats: ChatsPanel,
};

export default function Backups() {
  useAssistDefinition(BACKUPS_ASSIST_DEF, "page");
  const navigate = useNavigate();

  // Each place is a route: /admin/backups (Backup), /admin/backups/restore,
  // /admin/backups/restore/chosen (Import chosen items), /admin/backups/log and
  // one per section.
  const { tab, setTab, subpath } = useTabRoute<BackupsRoute>({
    basePath: BACKUPS_BASE_PATH,
    tabs: BACKUPS_ROUTES,
    defaultTab: "backup",
    slugs: BACKUPS_ROUTE_SLUGS,
  });
  const chosen = tab === "restore" && subpath[0] === CHOSEN_ITEMS_SEGMENT;
  const title = chosen ? CHOSEN_ITEMS_LABEL : BACKUPS_ROUTE_LABELS[tab];
  const description = chosen ? CHOSEN_ITEMS_DESCRIPTION : BACKUPS_ROUTE_DESCRIPTIONS[tab];

  const menuItems = useMemo<RowAction[]>(() => {
    const sections = BACKUPS_SECTIONS.map((section, index) => ({
      key: section,
      label: BACKUPS_ROUTE_LABELS[section],
      separatorBefore: index === 0,
      onSelect: () => setTab(section),
    }));
    return [
      // The way back to the whole-instance tabs, first and apart from the sections.
      { key: "everything", label: EVERYTHING_LABEL, onSelect: () => setTab("backup") },
      ...sections,
      { key: "chosen", label: CHOSEN_ITEMS_LABEL, separatorBefore: true, onSelect: () => navigate(CHOSEN_ITEMS_PATH) },
    ];
  }, [navigate, setTab]);

  const stickyHeader = (
    <ResponsiveTabHeader
      role="navigation"
      aria-label="Backups"
      overflowTabs={false}
      data-assist-surface={`Backups › ${title}`}
      persistentActions={(
        <RowActionsDropdown
          items={menuItems}
          ariaLabel="More backup sections"
          sheetTitle="Backup sections"
          align="end"
          contentClassName="w-56"
          trigger={(
            <button
              type="button"
              aria-label="More backup sections"
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        />
      )}
    >
      {BACKUPS_TABS.map((value) => (
        <ResponsiveTab key={value} active={tab === value} onClick={() => setTab(value)}>
          {BACKUPS_ROUTE_LABELS[value]}
        </ResponsiveTab>
      ))}
      {/* An open "..." section shows where you are, beside the tabs that lead back. */}
      {isBackupsSection(tab) ? (
        <ResponsiveTab key={tab} active data-backups-section={tab} onClick={() => setTab(tab)}>
          {BACKUPS_ROUTE_LABELS[tab]}
        </ResponsiveTab>
      ) : null}
    </ResponsiveTabHeader>
  );

  const SectionPanel = isBackupsSection(tab) ? SECTION_PANELS[tab] : null;

  return (
    <PageShell
      stickyHeader={stickyHeader}
      fullBleedHeader
      pageHeader={(
        <PageHeader
          icon={Archive}
          title={title}
          titleAction={(
            <AssistExplainButton
              prompt={`Explain the ${title} part of the Backups page: what it does, what it carries and what stays behind, and what happens when I use it.`}
              title="Help with backups"
            />
          )}
          description={description}
        />
      )}
    >
      <div className="w-full space-y-6">
        {tab === "backup" ? <BackupTab /> : null}
        {tab === "restore" ? <RestoreTab intent={chosen ? "chosen" : "restore"} /> : null}
        {tab === "log" ? <AuditPanel /> : null}
        {SectionPanel ? (
          <SectionFrame label={title}>
            <SectionPanel />
          </SectionFrame>
        ) : null}
      </div>
    </PageShell>
  );
}
