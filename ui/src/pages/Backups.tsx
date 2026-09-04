import { Archive } from "lucide-react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { useTabRoute } from "@/lib/tab-routes";

export type BackupTab =
  | "projects" | "agents" | "skills" | "flowsJobs" | "workspaces"
  | "memorySpaces" | "scheduledTasks" | "contacts" | "chats" | "imports" | "audit";

const BACKUP_TABS: readonly BackupTab[] = [
  "projects", "agents", "skills", "flowsJobs", "workspaces",
  "memorySpaces", "scheduledTasks", "contacts", "chats", "imports", "audit",
];

/** One line per tab, saying what that export actually contains. The page used
 *  to describe the whole feature once, above ten different things. */
const BACKUP_TAB_DESCRIPTIONS: Partial<Record<BackupTab, string>> = {
  projects: "A whole project in one file: its agents, files, automations and settings, ready to move somewhere else or keep as a copy.",
  agents: "Your agents, with the training and settings that make them behave the way they do.",
  skills: "The skills installed here, so another installation can have the same ones.",
  flowsJobs: "Your flows and the jobs built from them.",
  workspaces: "The files your agents work in.",
  memorySpaces: "What your agents remember, and the settings that shape how they file it.",
  scheduledTasks: "Work that runs on a timetable, with its schedule intact.",
  contacts: "Your address book: people, their channels and the lists they belong to.",
  chats: "Your conversations, with the files uploaded into them. A chat brought in here keeps its title, its project and everything that was said.",
  imports: "Bring a file back in. You see exactly what it will add or change before anything is written.",
  audit: "What has been exported or imported here, and when.",
};

/** camelCase keys would make ugly URLs; the panels keep their keys. The Import
 *  tab is one tab, so its slug is singular: the plural key is internal. */
export const BACKUP_TAB_SLUGS: Partial<Record<BackupTab, string>> = {
  flowsJobs: "flows-jobs",
  memorySpaces: "memory-spaces",
  scheduledTasks: "scheduled-tasks",
  imports: "import",
};
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import AgentExportPanel from "./backups/AgentExportPanel";
import SharedSkillsPanel from "./backups/SharedSkillsPanel";
import FlowsJobsPanel from "./backups/FlowsJobsPanel";
import WorkspacesPanel from "./backups/WorkspacesPanel";
import MemorySpacesPanel from "./backups/MemorySpacesPanel";
import ImportsPanel from "./backups/ImportsPanel";
import AuditPanel from "./backups/AuditPanel";
import ProjectsPanel from "./backups/ProjectsPanel";
import ScheduledTasksPanel from "./backups/ScheduledTasksPanel";
import ChatsPanel from "./backups/ChatsPanel";
import ContactsPanel from "./backups/ContactsPanel";

const BACKUPS_ASSIST_DEF = defineAssist({
  id: "backups",
  title: "Backups",
  coverage: {
    level: "info",
    notes:
      "Export and import are operator-driven in the browser (pick what to include, download the zip, " +
      "upload one back, review the pre-flight) and there is no agent tool for them; the assistant " +
      "explains what travels and how import behaves, it does not perform them.",
  },
  summary:
    "The Backups page (Export / Import): move your setup in and out as zip archives -- agents (with " +
    "their skills, workspace, and optionally secrets), the shared skill library and system notes, and " +
    "flows, jobs, workspaces, first-class Memory Spaces, Scheduled Tasks, contacts, whole chats with the " +
    "files uploaded into them, and project membership. The Import tab merges by default and " +
    "shows a pre-flight before writing; an " +
    "audit log records every export and import.",
  skills: ["ui-backups"],
  panel: {
    autoOpen: true,
    title: "Backups",
    placeholder: "Ask about exporting or importing…",
  },
  prompts: [
    {
      id: "what-can-i-export",
      label: "What can I export?",
      prompt:
        "Explain what I can export and import here, and what travels with each kind -- agents, skills, " +
        "flows & jobs, workspaces, Memory Spaces, chats, and project membership.",
    },
    {
      id: "move-a-conversation",
      label: "Take a conversation somewhere else",
      prompt:
        "I want to move one chat to another installation, or keep a copy of it. What comes across with " +
        "it, what does not, and what happens if a chat with the same identity is already there?",
    },
    {
      id: "move-agent",
      label: "Move an agent to another installation",
      prompt:
        "I want to copy an agent (with its skills) to another installation. Walk me through exporting it " +
        "here and importing it there, and what will and won't come across.",
    },
  ],
});

export default function Backups() {
  useAssistDefinition(BACKUPS_ASSIST_DEF, "page");
  const TABS: ReadonlyArray<readonly [value: BackupTab, label: string]> = [
    ["projects", "Project Bundle"],
    ["agents", "Agents"],
    ["skills", "Skills"],
    ["flowsJobs", "Flows & Jobs"],
    ["workspaces", "Workspaces"],
    ["memorySpaces", "Memory Spaces"],
    ["scheduledTasks", "Scheduled Tasks"],
    ["contacts", "Contacts"],
    ["chats", "Chats"],
    ["imports", "Import"],
    ["audit", "Audit Log"],
  ];

  // Each tab is a route: /admin/backups/<slug>, with Project Bundle at the
  // bare path. camelCase keys get hyphenated slugs, web convention.
  const { tab, setTab } = useTabRoute<BackupTab>({
    basePath: "/admin/backups",
    tabs: BACKUP_TABS,
    defaultTab: "projects",
    slugs: BACKUP_TAB_SLUGS,
  });

  const stickyHeader = (
    <ResponsiveTabHeader>
      {TABS.map(([value, label]) => (
        <ResponsiveTab key={value} active={tab === value} onClick={() => setTab(value)}>
          {label}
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
          icon={Archive}
          title={TABS.find(([value]) => value === tab)?.[1] ?? "Export / Import"}
          titleAction={(
            <AssistExplainButton
              prompt={`Explain the ${TABS.find(([value]) => value === tab)?.[1] ?? "Export / Import"} tab on the backups page: what a file from here contains, what is left out of it, and what happens when I bring one back in.`}
              title="Help with backups"
            />
          )}
          description={BACKUP_TAB_DESCRIPTIONS[tab] ?? "Take a copy of your work out of Easy, or bring one back in. Importing shows you exactly what it will add or change before anything is written."}
        />
      )}
    >
      <div className="w-full space-y-6">
        <Tabs value={tab} onValueChange={setTab} className="w-full">
          <TabsContent value="projects" className="mt-6">
            <ProjectsPanel />
          </TabsContent>
          <TabsContent value="agents" className="mt-6">
            <AgentExportPanel />
          </TabsContent>
          <TabsContent value="skills" className="mt-6">
            <SharedSkillsPanel />
          </TabsContent>
          <TabsContent value="flowsJobs" className="mt-6">
            <FlowsJobsPanel />
          </TabsContent>
          <TabsContent value="workspaces" className="mt-6">
            <WorkspacesPanel />
          </TabsContent>
          <TabsContent value="memorySpaces" className="mt-6">
            <MemorySpacesPanel />
          </TabsContent>
          <TabsContent value="scheduledTasks" className="mt-6">
            <ScheduledTasksPanel />
          </TabsContent>
          <TabsContent value="contacts" className="mt-6">
            <ContactsPanel />
          </TabsContent>
          <TabsContent value="chats" className="mt-6">
            <ChatsPanel />
          </TabsContent>
          <TabsContent value="imports" className="mt-6">
            <ImportsPanel />
          </TabsContent>
          <TabsContent value="audit" className="mt-6">
            <AuditPanel />
          </TabsContent>
        </Tabs>
      </div>
    </PageShell>
  );
}
