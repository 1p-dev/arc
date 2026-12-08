import {
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useNavigate, useParams } from "react-router-dom";
import {
  AlertTriangle,
  Bot,
  Brain,
  Briefcase,
  CalendarClock,
  Check,
  ChevronRight,
  Contact2,
  HardDrive,
  Loader2,
  MessageSquare,
  Network,
  Pencil,
  Plus,
  Sparkles,
  Workflow,
  X,
} from "lucide-react";
import { toast } from "sonner";

import PageShell from "@/components/PageShell";
import { ProjectPicker } from "@/components/ProjectPicker";
import { OverlayScrollbar } from "@/components/OverlayScrollbar";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { CreateProjectDialog } from "@/components/projects/CreateProjectDialog";
import { ProjectAccountPoolsCard } from "@/components/projects/ProjectAccountPoolsCard";
import { ProjectAvatarPicker } from "@/components/projects/ProjectAvatarPicker";
import { ProjectOverviewParent } from "@/components/projects/ProjectOverviewParent";
import { ProjectTreeLine } from "@/components/projects/ProjectTreeLine";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useProject } from "@/contexts/ProjectContext";
import { formatAge } from "@/components/session-helpers";
import { useGateway } from "@/gateway/hooks";
import { listTeams, onTeamsChanged } from "@/gateway/teamsApi";
import {
  useJobList,
  useJobsApi,
  type SessionIndexRow,
} from "@/gateway/jobsApi";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { createRecentChatsWatch } from "./dashboardRecentChats";
import { useCronJobs } from "@/hooks/useCronJobs";
import { useFlows } from "@/hooks/useFlows";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import { PASSTHROUGH_AGENT_ID } from "@/lib/agent-project-policy";
import { buildProjectDeletionPrompt } from "@/lib/project-deletion";
import { projectChildren, projectDescendants } from "@/lib/project-tree";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import {
  PROJECT_ADVANCED_ROUTE,
  PROJECT_INSTRUCTIONS_ROUTE,
  PROJECT_AGENTS_ROUTE,
  PROJECT_AUTOMATIONS_ROUTE,
  PROJECT_KNOWLEDGE_ROUTE,
  PROJECT_MANAGE_ROUTE,
  PROJECT_MANAGE_SKILLS_ROUTE,
  PROJECT_ROUTE,
  projectAutomationRoute,
  projectEntityManageRoute,
  projectKnowledgeRoute,
  projectManageRoute,
  type ProjectAutomationSection,
  type ProjectKnowledgeSection,
} from "@/lib/project-routes";
import { cn } from "@/lib/utils";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { projectsMonitor } from "@/monitors/instances";
import {
  DEFAULT_PROJECT_ID,
  linkEntity,
  listProjectLinks,
  reconcileProjectEntities,
  searchProjectAvatarIcons,
  setProjectAvatar,
  unlinkEntity,
  updateProject,
  uploadProjectAvatar,
  type Project,
  type ProjectAvatar,
  type ProjectEntityType,
} from "@/monitors/projects";
import { defineAssist } from "@/site-assist/schema";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import InstructionsEditor from "@/components/InstructionsEditor";
import {
  useAssistDefinitions,
  useSiteAssist,
} from "@/site-assist/SiteAssistContext";

import { ProjectListToolbar } from "./ProjectListToolbar";
import {
  ProjectSelectionActions,
  ProjectSelectionControls,
} from "./ProjectSelectionControls";
import { Notice, NoticeText } from "@/components/ui/notice";

const ENTITY_PAGE_SIZE = 20;
const RECENT_CHAT_LIMIT = 8;
const NAME_LIST = new Intl.ListFormat("en-GB", { type: "conjunction" });

type EntityItem = { id: string; name: string };
type DashboardTab =
  | "overview"
  | "agents"
  | "automations"
  | "manage"
  | "knowledge"
  | "instructions"
  | "advanced";
type MembershipEntityType = Exclude<
  ProjectEntityType,
  "agent" | "workspace" | "memory"
>;
type ResourceEntityType = Extract<MembershipEntityType, "contact_list" | "team">;
type ProjectManageSection = ResourceEntityType | "skills";
type ProjectShellSection = MembershipEntityType | "skills";

const ProjectSkillsPanel = lazyWithRetry(() => import("./ProjectSkillsPanel"));
const ProjectKnowledgePanel = lazyWithRetry(() => import("./ProjectContextPanel"));

const RESOURCE_SECTIONS: Array<{
  type: ProjectEntityType;
  label: string;
  icon: typeof Bot;
}> = [
  { type: "agent", label: "Agents", icon: Bot },
  { type: "workspace", label: "Workspaces", icon: HardDrive },
  { type: "memory", label: "Memory Spaces", icon: Brain },
  { type: "job", label: "Jobs", icon: Briefcase },
  { type: "flow", label: "Flows", icon: Workflow },
  { type: "scheduled_task", label: "Scheduled tasks", icon: CalendarClock },
  { type: "contact_list", label: "Contact lists", icon: Contact2 },
  { type: "team", label: "Teams", icon: Network },
];

const MEMBERSHIP_SECTIONS = RESOURCE_SECTIONS.filter(
  (section): section is (typeof RESOURCE_SECTIONS)[number] & {
    type: MembershipEntityType;
  } =>
    section.type !== "agent" &&
    section.type !== "workspace" &&
    section.type !== "memory",
);

const AUTOMATION_SECTIONS = MEMBERSHIP_SECTIONS.filter(
  (section): section is (typeof MEMBERSHIP_SECTIONS)[number] & {
    type: ProjectAutomationSection;
  } =>
    section.type === "job" ||
    section.type === "flow" ||
    section.type === "scheduled_task",
);

const MANAGE_SECTIONS = MEMBERSHIP_SECTIONS.filter(
  (section): section is (typeof MEMBERSHIP_SECTIONS)[number] & {
    type: ResourceEntityType;
  } => section.type === "contact_list" || section.type === "team",
);

const RESOURCE_SECTION_TITLES: Record<MembershipEntityType, string> = {
  job: "Jobs in this project",
  flow: "Flows in this project",
  scheduled_task: "Scheduled tasks in this project",
  contact_list: "Contact lists in this project",
  team: "Teams in this project",
};

const RESOURCE_SECTION_DESCRIPTIONS: Record<MembershipEntityType, string> = {
  job: "Jobs assigned to this project. Moving a job here removes it from its previous project.",
  flow: "Flows available to this project.",
  scheduled_task:
    "Scheduled tasks assigned to this project. Moving a task here removes it from its previous project.",
  contact_list: "Contact lists available to this project.",
  team:
    "Teams available to this project. A team may be in several projects, and its members need not be in this one.",
};

function emptyEntityLinks(): Record<ProjectEntityType, Set<string>> {
  return {
    agent: new Set(),
    workspace: new Set(),
    memory: new Set(),
    job: new Set(),
    flow: new Set(),
    scheduled_task: new Set(),
    contact_list: new Set(),
    team: new Set(),
  };
}

function typeLabel(type: ProjectEntityType): string {
  return RESOURCE_SECTIONS.find((section) => section.type === type)?.label ?? "Items";
}

function metricValue(project: Project, type: ProjectEntityType): number {
  return project.counts[type];
}

function isMembershipEntityType(
  value: string | undefined,
): value is MembershipEntityType {
  return MEMBERSHIP_SECTIONS.some((section) => section.type === value);
}

function isAutomationEntityType(
  value: string | undefined,
): value is ProjectAutomationSection {
  return AUTOMATION_SECTIONS.some((section) => section.type === value);
}

function isProjectManageSection(
  value: string | undefined,
): value is ProjectManageSection {
  return value === "skills" || value === "contact_list" || value === "team";
}

function isProjectKnowledgeSection(
  value: string | undefined,
): value is ProjectKnowledgeSection {
  return (
    value === "memory-spaces" ||
    value === "workspaces" ||
    value === "fold-sources"
  );
}

function automationSectionFromRoute(
  value: string | undefined,
): ProjectAutomationSection {
  if (value === "flows" || value === "flow") return "flow";
  if (value === "scheduled-tasks" || value === "scheduled_task") {
    return "scheduled_task";
  }
  return "job";
}

const PROJECT_ASSIST_DEFS = [
  defineAssist({
    id: "project-overview",
    title: "Manage Project: Overview",
    coverage: {
      level: "partial",
      notes:
        "The assistant can inspect and update the project through operator tools; the avatar picker and recent-chat controls are used on the page.",
    },
    summary:
      "Overview shows the selected project's editable name, description and avatar, headline counts, recent chats " +
      "and a summary of the agents, automations, knowledge and resources it contains.",
    skills: ["ui-projects"],
    prompts: [
      {
        id: "summarise-project",
        label: "Summarise this project",
        prompt: "Summarise this project, what it contains and anything that needs attention.",
      },
    ],
  }),
  defineAssist({
    id: "project-agents",
    title: "Manage Project: Agents",
    coverage: {
      level: "partial",
      notes:
        "Operator tools can manage ordinary agent membership; required main and System agents stay locked.",
    },
    summary:
      "Agents manages the team attached to this project. Adding an ordinary agent also brings its primary " +
      "Memory Space and canonical Workspace; required main and System agents cannot be removed.",
    skills: ["ui-projects"],
    prompts: [
      {
        id: "review-project-agents",
        label: "Review this project's agents",
        prompt: "Review the agents in this project and help me make the requested membership changes.",
      },
    ],
  }),
  defineAssist({
    id: "project-automations-jobs",
    title: "Manage Project: Jobs",
    coverage: {
      level: "partial",
      notes: "Operator tools can move Jobs between projects; the page also supports search and bulk selection.",
    },
    summary:
      "The Jobs section lists Jobs assigned to this project. A Job belongs to one project at a time, so adding it " +
      "here moves it from its previous project.",
    skills: ["ui-projects"],
  }),
  defineAssist({
    id: "project-automations-flows",
    title: "Manage Project: Flows",
    coverage: {
      level: "partial",
      notes: "Operator tools can add or remove Flow membership; the page also supports search and bulk selection.",
    },
    summary:
      "The Flows section controls which reusable automations are available in this project. Flows may be linked " +
      "to more than one project.",
    skills: ["ui-projects"],
  }),
  defineAssist({
    id: "project-automations-scheduled-tasks",
    title: "Manage Project: Scheduled Tasks",
    coverage: {
      level: "partial",
      notes:
        "Operator tools can move Scheduled Tasks between projects; the page also supports search and bulk selection.",
    },
    summary:
      "The Scheduled Tasks section lists recurring tasks assigned to this project. A task belongs to one project " +
      "at a time, so adding it here moves it from its previous project.",
    skills: ["ui-projects"],
  }),
  defineAssist({
    id: "project-resources-contact-lists",
    title: "Manage Project: Contact Lists",
    coverage: {
      level: "partial",
      notes:
        "Operator tools can add or remove Contact List membership; the page also supports search and bulk selection.",
    },
    summary:
      "Contact Lists controls which address books are available to this project. A list may be linked to more than " +
      "one project.",
    skills: ["ui-projects"],
  }),
  defineAssist({
    id: "project-resources-teams",
    title: "Manage Project: Teams",
    coverage: {
      level: "partial",
      notes:
        "Operator tools can add or remove Team membership; the page also supports search and bulk selection.",
    },
    summary:
      "Teams controls which teams are available to this project. A team may be linked to more than one project, " +
      "and its members need not be in this one; the Teams page warns where a member is not.",
    skills: ["ui-projects"],
  }),
  defineAssist({
    id: "project-resources-skills",
    title: "Manage Project: Skills",
    coverage: {
      level: "partial",
      notes:
        "The assistant can explain and work with project skills through the skill tools; visibility and previews are also controlled on the page.",
    },
    summary:
      "Project Skills are owned by this project and override shared skills with the same name. This section previews " +
      "them and sets whether each skill is always loaded, hinted, searchable or routed only.",
    skills: ["ui-projects"],
  }),
  defineAssist({
    id: "project-knowledge-memory-spaces",
    title: "Manage Project: Memory Spaces",
    coverage: {
      level: "partial",
      notes:
        "Operator tools can inspect and manage context connections; global access and broad changes need deliberate confirmation.",
    },
    summary:
      "Memory Spaces connects shared durable knowledge to this project as Use or Use and update. Agent-owned Spaces " +
      "follow their agent rather than being linked independently here." +
      " Each row the project reaches also sets whether searches look there automatically or only when asked for.",
    skills: ["ui-projects"],
  }),
  defineAssist({
    id: "project-knowledge-workspaces",
    title: "Manage Project: Workspaces",
    coverage: {
      level: "partial",
      notes:
        "Operator tools can inspect and manage context connections; semantic search still needs an intentional Fold attachment.",
    },
    summary:
      "Workspaces connects standalone file spaces to this project as Use or Use and update. Agent-owned and " +
      "Memory-Space-owned Workspaces follow their owner." +
      " Each row the project reaches also sets whether searches look there automatically or only when asked for.",
    skills: ["ui-projects"],
  }),
  defineAssist({
    id: "project-knowledge-fold-sources",
    title: "Manage Project: Fold Sources",
    coverage: {
      level: "partial",
      notes:
        "Operator tools can inspect and manage context connections when this agent has access; source onboarding may still be interactive.",
    },
    summary:
      "Fold Sources connects an existing standalone semantic source directly to this project. This is for sources " +
      "that are not already represented by a Memory Space or Workspace connection." +
      " Each row the project reaches also sets whether searches look there automatically or only when asked for.",
    skills: ["ui-projects"],
  }),
  defineAssist({
    id: "project-instructions",
    title: "Project instructions",
    coverage: {
      level: "full",
      notes:
        "The operator edits PROJECT-AGENTS.md here, saved at once. An agent changes it only with the " +
        "operator's yes: the file tools refuse it, and the instructions tool (file=project) puts the whole " +
        "new file on a card in the operator's chat.",
    },
    summary:
      "Instructions loaded for every agent and chat in this project, after the site-wide ALL-AGENTS.md " +
      "and before each agent's own AGENTS.md. Every line costs recurring prompt tokens on every turn in " +
      "this project, so the file stays short and is consolidated rather than appended to.",
    skills: ["ui-projects"],
    prompts: [
      {
        id: "review-project-instructions",
        label: "Review these instructions",
        prompt:
          "Read this project's PROJECT-AGENTS.md and tell me whether every line still needs to apply to " +
          "every agent and chat in the project, and what could be removed or moved to a narrower scope.",
      },
      {
        id: "add-project-rule",
        label: "Add a project rule",
        mode: "draft",
        prompt:
          "I want a rule that applies to every agent and chat in this project. Ask me what it is, confirm " +
          "it belongs at project scope rather than one agent, then add it as briefly as possible.",
      },
    ],
  }),
  defineAssist({
    id: "project-advanced",
    title: "Manage Project: Advanced",
    coverage: {
      level: "partial",
      notes:
        "Deletion requires a logged, itemised review and explicit confirmation. The assistant must not collapse it into an immediate delete call.",
    },
    summary:
      "Advanced reviews the impact of deleting the selected project. It chooses a migration destination and starts " +
      "a logged assistant review of every chat and resource before the project itself can be deleted.",
    skills: ["ui-projects"],
    prompts: [
      {
        id: "review-project-deletion",
        label: "Review project deletion",
        prompt: "Review the safe deletion plan for this project. Do not change anything until I confirm the itemised plan.",
      },
    ],
  }),
] as const;

export function ProjectDashboard({ project }: { project: Project }) {
  const navigate = useNavigate();
  const { projects, setSelectedProjectId } = useProject();
  const { openWithPrompt } = useSiteAssist();
  const { "*": routePath = "" } = useParams<{ "*": string }>();
  const gateway = useGateway();
  const { listSessionIndex } = useJobsApi();
  const { jobs } = useJobList({ limit: 1000 });
  const { jobs: scheduledTasks } = useCronJobs();
  const { flows } = useFlows();
  const routeSegments = routePath.split("/").filter(Boolean);
  const legacyEditRoute = routeSegments[0] === "edit";
  const typeSegment = routeSegments[1];
  const legacyAutomationRoute =
    (legacyEditRoute || routeSegments[0] === "manage") &&
    isAutomationEntityType(typeSegment);
  const activeTab: DashboardTab = legacyAutomationRoute
    ? "automations"
    : legacyEditRoute
      ? routeSegments.length === 1
        ? "overview"
        : routeSegments[1] === "advanced"
          ? "advanced"
          : "manage"
      : routeSegments.length === 0 || routeSegments[0] === "overview"
        ? "overview"
        : routeSegments[0] === "agents"
          ? "agents"
          : routeSegments[0] === "automations"
            ? "automations"
            : routeSegments[0] === "knowledge"
              ? "knowledge"
              : routeSegments[0] === "instructions"
                ? "instructions"
                : routeSegments[0] === "advanced"
                ? "advanced"
                : routeSegments[0] === "manage"
                  ? "manage"
                  : "overview";
  const activeKnowledgeSection: ProjectKnowledgeSection =
    activeTab === "knowledge" && isProjectKnowledgeSection(typeSegment)
      ? typeSegment
      : "memory-spaces";
  const activeAutomationSection = automationSectionFromRoute(typeSegment);
  const activeSection: ProjectManageSection = isProjectManageSection(typeSegment)
    ? typeSegment
    : "contact_list";
  const assistDefinitionId = activeTab === "automations"
    ? `project-automations-${
        activeAutomationSection === "job"
          ? "jobs"
          : activeAutomationSection === "flow"
            ? "flows"
            : "scheduled-tasks"
      }`
    : activeTab === "manage"
      ? `project-resources-${
          activeSection === "skills" ? "skills" : activeSection === "team" ? "teams" : "contact-lists"
        }`
      : activeTab === "knowledge"
        ? `project-knowledge-${activeKnowledgeSection}`
        : `project-${activeTab}`;
  useAssistDefinitions(PROJECT_ASSIST_DEFS, assistDefinitionId, "tab");
  const assistSurfaceLabel = activeTab === "automations"
    ? `Manage Project > Automations > ${
        activeAutomationSection === "job"
          ? "Jobs"
          : activeAutomationSection === "flow"
            ? "Flows"
            : "Scheduled Tasks"
      }`
    : activeTab === "manage"
      ? `Manage Project > Resources > ${
          activeSection === "skills" ? "Skills" : activeSection === "team" ? "Teams" : "Contact Lists"
        }`
      : activeTab === "knowledge"
        ? `Manage Project > Knowledge > ${
            activeKnowledgeSection === "memory-spaces"
              ? "Memory Spaces"
              : activeKnowledgeSection === "workspaces"
                ? "Workspaces"
                : "Fold Sources"
          }`
        : `Manage Project > ${
            activeTab === "overview"
              ? "Overview"
              : activeTab === "agents"
                ? "Agents"
                : activeTab === "instructions"
                  ? "Instructions"
                  : "Advanced"
          }`;
  const canonicalRoute =
    activeTab === "overview"
      ? ""
      : activeTab === "agents"
        ? "agents"
        : activeTab === "automations"
          ? projectAutomationRoute(activeAutomationSection).slice(
              PROJECT_ROUTE.length + 1,
            )
      : activeTab === "knowledge"
        ? projectKnowledgeRoute(activeKnowledgeSection).slice(
            PROJECT_ROUTE.length + 1,
          )
        : activeTab === "instructions"
          ? "instructions"
        : activeTab === "advanced"
          ? "advanced"
          : activeSection === "contact_list"
            ? "manage"
            : `manage/${activeSection}`;
  const [contactLists, setContactLists] = useState<EntityItem[]>([]);
  const [teams, setTeams] = useState<EntityItem[]>([]);
  const [links, setLinks] =
    useState<Record<ProjectEntityType, Set<string>>>(emptyEntityLinks);
  const [lockedLinks, setLockedLinks] =
    useState<Record<ProjectEntityType, Set<string>>>(emptyEntityLinks);
  const [recentChats, setRecentChats] = useState<SessionIndexRow[]>([]);
  const [chatTotal, setChatTotal] = useState(0);
  const [recentLoading, setRecentLoading] = useState(true);

  useEffect(() => {
    if (routePath === canonicalRoute) return;
    navigate(
      activeTab === "overview"
        ? PROJECT_ROUTE
        : activeTab === "agents"
          ? PROJECT_AGENTS_ROUTE
          : activeTab === "automations"
            ? projectAutomationRoute(activeAutomationSection)
        : activeTab === "knowledge"
          ? projectKnowledgeRoute(activeKnowledgeSection)
          : activeTab === "instructions"
            ? PROJECT_INSTRUCTIONS_ROUTE
          : activeTab === "advanced"
            ? PROJECT_ADVANCED_ROUTE
            : projectManageRoute(activeSection),
      { replace: true },
    );
  }, [
    activeAutomationSection,
    activeKnowledgeSection,
    activeSection,
    activeTab,
    canonicalRoute,
    navigate,
    routePath,
  ]);

  const refreshLinks = useCallback(async () => {
    try {
      const rows = await listProjectLinks(gateway, project.id);
      const next = emptyEntityLinks();
      const nextLocked = emptyEntityLinks();
      for (const row of rows) {
        // A type this build does not know (a runtime ahead of the UI) is
        // skipped, so the links it does know still load.
        if (!Object.hasOwn(next, row.entityType)) continue;
        next[row.entityType].add(row.entityId);
        if (row.mutable === false) nextLocked[row.entityType].add(row.entityId);
      }
      setLinks(next);
      setLockedLinks(nextLocked);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to load project members.",
      );
    }
  }, [gateway, project.id]);

  const refreshRecentChats = useCallback(async () => {
    setRecentLoading(true);
    try {
      const result = await listSessionIndex({
        projectId: project.id,
        limit: RECENT_CHAT_LIMIT,
        offset: 0,
        orderBy: "lastTextAt",
        order: "desc",
      });
      setRecentChats(
        result.sessions.filter(
          (session) => session.agentId !== PASSTHROUGH_AGENT_ID,
        ),
      );
      setChatTotal(result.total);
    } catch {
      setRecentChats([]);
      setChatTotal(0);
    } finally {
      setRecentLoading(false);
    }
  }, [listSessionIndex, project.id]);

  useEffect(() => {
    void refreshLinks();
  }, [refreshLinks]);
  useEffect(() => {
    void refreshRecentChats();
  }, [refreshRecentChats]);
  useEffect(() => {
    void gateway
      .request("contacts.lists.list", {})
      .then((response) => {
        const rows = response.ok
          ? ((
              response.payload as
                { lists?: Array<{ id: string; name: string }> } | undefined
            )?.lists ?? [])
          : [];
        setContactLists(rows.map((list) => ({ id: list.id, name: list.name })));
      })
      .catch(() => setContactLists([]));
  }, [gateway]);
  // Teams are read here as contact lists are, and again when one changes.
  useEffect(() => {
    const load = () =>
      void listTeams(gateway)
        .then((rows) => setTeams(rows.map((team) => ({ id: team.id, name: team.name }))))
        .catch(() => setTeams([]));
    load();
    return onTeamsChanged(gateway, load);
  }, [gateway]);
  useEffect(() => {
    if (gateway.status !== "connected") return;
    void Promise.all([
      reconcileProjectEntities(
        gateway,
        "flow",
        flows.map((flow) => `${flow.workspaceId}::${flow.name}`),
      ),
      reconcileProjectEntities(
        gateway,
        "scheduled_task",
        scheduledTasks.map((task) => task.id),
      ),
    ])
      .then(refreshLinks)
      .catch(() => undefined);
  }, [flows, gateway, refreshLinks, scheduledTasks]);
  useEffect(
    () =>
      gateway.on("projects.updated", () => {
        void refreshLinks();
      }),
    [gateway, refreshLinks],
  );
  // Read the recent chats again only for an event that can change them, and
  // at most once per window (dashboardRecentChats.ts): it used to re-read on
  // every message in every chat on the install.
  const refreshRecentChatsRef = useRef(refreshRecentChats);
  refreshRecentChatsRef.current = refreshRecentChats;
  const recentChatsWatch = useMemo(
    () => createRecentChatsWatch(() => void refreshRecentChatsRef.current(), {
      passthroughAgentId: PASSTHROUGH_AGENT_ID,
    }),
    [],
  );
  useEffect(() => () => recentChatsWatch.cancel(), [recentChatsWatch]);
  useEffect(() => {
    recentChatsWatch.listed(recentChats.map((chat) => chat.sessionKey));
  }, [recentChats, recentChatsWatch]);
  useOrchestrationEvents(
    useCallback(
      (event) => recentChatsWatch.offer(event),
      [recentChatsWatch],
    ),
  );

  const entities = useMemo<Record<MembershipEntityType, EntityItem[]>>(
    () => ({
      job: jobs.map((job) => ({ id: job.id, name: job.title || job.id })),
      flow: flows.map((flow) => ({
        id: `${flow.workspaceId}::${flow.name}`,
        name: flow.name,
      })),
      scheduled_task: scheduledTasks.map((task) => ({
        id: task.id,
        name: task.name || task.id,
      })),
      contact_list: contactLists,
      team: teams,
    }),
    [contactLists, flows, jobs, scheduledTasks, teams],
  );

  const tabs: Array<{ id: DashboardTab; label: string; route: string }> = [
    { id: "overview", label: "Overview", route: PROJECT_ROUTE },
    { id: "agents", label: "Agents", route: PROJECT_AGENTS_ROUTE },
    {
      id: "automations",
      label: "Automations",
      route: PROJECT_AUTOMATIONS_ROUTE,
    },
    { id: "manage", label: "Resources", route: PROJECT_MANAGE_ROUTE },
    { id: "knowledge", label: "Knowledge", route: PROJECT_KNOWLEDGE_ROUTE },
    {
      id: "instructions",
      label: "Instructions",
      route: PROJECT_INSTRUCTIONS_ROUTE,
    },
    { id: "advanced", label: "Advanced", route: PROJECT_ADVANCED_ROUTE },
  ];
  // The shared strip, not a local copy of it: that is what puts these tabs on
  // the page gutter with the leading one flush, same as every other page.
  const stickyHeader = (
    <ResponsiveTabHeader role="navigation" aria-label="Project sections">
      {tabs.map((tab) => (
        <ResponsiveTab
          key={tab.id}
          active={activeTab === tab.id}
          onClick={() => navigate(tab.route)}
          className="min-h-11"
        >
          {tab.label}
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  );

  return (
    <PageShell stickyHeader={stickyHeader} fullBleedHeader>
      <div className="space-y-6" data-assist-surface={assistSurfaceLabel}>
        {activeTab === "overview" ? (
          <ProjectHeaderEditor
            project={project}
            projects={projects}
            gateway={gateway}
            editable
          />
        ) : null}

        {activeTab === "overview" ? (
          <ProjectOverview
            project={project}
            chatTotal={chatTotal}
            recentChats={recentChats}
            recentLoading={recentLoading}
            onOpenChat={(key) =>
              navigate(`/chat/${key.replaceAll(":", "/")}`)
            }
            onManageType={(type) => {
              if (type === "agent") {
                navigate(PROJECT_AGENTS_ROUTE);
              } else if (type === "memory") {
                navigate(projectKnowledgeRoute("memory-spaces"));
              } else if (type === "workspace") {
                navigate(projectKnowledgeRoute("workspaces"));
              } else {
                navigate(projectEntityManageRoute(type));
              }
            }}
          />
        ) : activeTab === "manage" && activeSection === "skills" ? (
          <ProjectManageShell
            activeSection="skills"
            sections={MANAGE_SECTIONS}
            includeSkills
            links={links}
            onSectionChange={(section) => navigate(projectManageRoute(section))}
          >
            <TabsContent value="skills" className="mt-5">
              <Suspense fallback={<ProjectSkillsPanelFallback />}>
                <ProjectSkillsPanel key={project.id} project={project} />
              </Suspense>
            </TabsContent>
          </ProjectManageShell>
        ) : activeTab === "agents" ? (
          <Suspense fallback={<ProjectKnowledgePanelFallback />}>
            <ProjectKnowledgePanel
              key={project.id}
              project={project}
              section="agents"
              onSectionChange={() => undefined}
            />
          </Suspense>
        ) : activeTab === "automations" ? (
          <ProjectMembershipEditor
            project={project}
            gateway={gateway}
            entities={entities}
            links={links}
            lockedLinks={lockedLinks}
            sections={AUTOMATION_SECTIONS}
            activeType={activeAutomationSection}
            onActiveTypeChange={(type) => {
              if (isAutomationEntityType(type)) {
                navigate(projectAutomationRoute(type));
              }
            }}
            onRefresh={refreshLinks}
          />
        ) : activeTab === "manage" ? (
          <ProjectMembershipEditor
            project={project}
            gateway={gateway}
            entities={entities}
            links={links}
            lockedLinks={lockedLinks}
            sections={MANAGE_SECTIONS}
            activeType={activeSection === "team" ? "team" : "contact_list"}
            onActiveTypeChange={(type) =>
              navigate(projectEntityManageRoute(type))
            }
            onSkills={() => navigate(PROJECT_MANAGE_SKILLS_ROUTE)}
            onRefresh={refreshLinks}
          />
        ) : activeTab === "knowledge" ? (
          <Suspense fallback={<ProjectKnowledgePanelFallback />}>
            <ProjectKnowledgePanel
              key={project.id}
              project={project}
              section={activeKnowledgeSection}
              onSectionChange={(section: ProjectKnowledgeSection) =>
                navigate(projectKnowledgeRoute(section))
              }
            />
          </Suspense>
        ) : activeTab === "instructions" ? (
          <InstructionsEditor
            key={project.id}
            target={{ scope: "project", projectId: project.id }}
            surfaceLabel={assistSurfaceLabel}
            description={`Instructions in PROJECT-AGENTS.md are loaded for every agent and chat in "${project.name}", on every turn.`}
          />
        ) : (
          <ProjectAdvanced
            project={project}
            projects={projects}
            gateway={gateway}
            chatTotal={chatTotal}
            onOpenProject={(projectId) => {
              setSelectedProjectId(projectId);
              navigate(PROJECT_ROUTE);
            }}
            onStartReview={(destination) =>
              openWithPrompt(
                buildProjectDeletionPrompt({
                  project,
                  destination,
                }),
                { mode: "send" },
              )
            }
          />
        )}
      </div>
    </PageShell>
  );
}

function ProjectSkillsPanelFallback() {
  return (
    <div
      className="flex min-h-48 items-center justify-center gap-2 text-sm text-muted-foreground"
      role="status"
    >
      <Loader2 className="h-4 w-4 animate-spin" />
      Loading project skills...
    </div>
  );
}

function ProjectKnowledgePanelFallback() {
  return (
    <div
      className="flex min-h-48 items-center justify-center gap-2 text-sm text-muted-foreground"
      role="status"
    >
      <Loader2 className="h-4 w-4 animate-spin" />
      Loading project knowledge…
    </div>
  );
}

function ProjectManageShell({
  activeSection,
  sections,
  includeSkills = false,
  links,
  onSectionChange,
  children,
}: {
  activeSection: ProjectShellSection;
  sections: Array<{ type: MembershipEntityType; label: string }>;
  includeSkills?: boolean;
  links: Record<ProjectEntityType, Set<string>>;
  onSectionChange: (section: ProjectShellSection) => void;
  children: ReactNode;
}) {
  return (
    <div className="space-y-4">
      <Tabs
        value={activeSection}
        onValueChange={(value) =>
          onSectionChange(value as ProjectShellSection)
        }
      >
        <TabsList variant="underline" aria-label="Project resource sections">
          {sections.map(({ type, label: sectionLabel }) => (
            <TabsTrigger
              key={type}
              variant="underline"
              value={type}
              className="min-h-11"
            >
              {sectionLabel}
              <Badge variant="secondary" className="ml-2">
                {links[type].size}
              </Badge>
            </TabsTrigger>
          ))}
          {includeSkills ? (
            <TabsTrigger
              variant="underline"
              value="skills"
              className="min-h-11"
            >
              <Sparkles className="mr-1.5 h-3.5 w-3.5" />
              Skills
            </TabsTrigger>
          ) : null}
        </TabsList>
        {children}
      </Tabs>
    </div>
  );
}

function ProjectOverview({
  project,
  chatTotal,
  recentChats,
  recentLoading,
  onOpenChat,
  onManageType,
}: {
  project: Project;
  chatTotal: number;
  recentChats: SessionIndexRow[];
  recentLoading: boolean;
  onOpenChat: (key: string) => void;
  onManageType: (type: ProjectEntityType) => void;
}) {
  const topMetrics = [
    { label: "Chats", value: chatTotal, icon: MessageSquare },
    { label: "Agents", value: project.counts.agent, icon: Bot },
    { label: "Jobs", value: project.counts.job, icon: Briefcase },
    {
      label: "Automations",
      value: project.counts.flow + project.counts.scheduled_task,
      icon: Workflow,
    },
  ];

  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {topMetrics.map(({ label, value, icon: Icon }) => (
          <Card key={label} className="p-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-xs text-muted-foreground">{label}</p>
                <p className="mt-1 text-2xl font-semibold">{value}</p>
              </div>
              <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-sidebar-accent">
                <Icon className="h-5 w-5 text-brand-icon" />
              </span>
            </div>
          </Card>
        ))}
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1.35fr)_minmax(18rem,0.65fr)]">
        <Card className="overflow-hidden">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <div>
              <h2 className="text-base font-semibold">Recent chats</h2>
              <p className="text-xs text-muted-foreground">
                Latest conversations assigned to this project.
              </p>
            </div>
            <Badge variant="secondary">{chatTotal}</Badge>
          </div>
          {recentLoading && recentChats.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading chats...
            </div>
          ) : recentChats.length === 0 ? (
            <p className="py-12 text-center text-sm text-muted-foreground">
              No chats in this project yet.
            </p>
          ) : (
            <div className="divide-y divide-border">
              {recentChats.map((session) => {
                const timestamp = Date.parse(
                  session.lastTextAt || session.updatedAt,
                );
                const age = Number.isFinite(timestamp)
                  ? formatAge(Date.now() - timestamp)
                  : "";
                return (
                  <button
                    key={session.sessionKey}
                    type="button"
                    className="flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left hover:bg-accent/40"
                    onClick={() => onOpenChat(session.sessionKey)}
                  >
                    <MessageSquare className="h-4 w-4 shrink-0 text-brand-icon" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">
                        {session.title || "Untitled chat"}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {session.agentId || "Agent"}
                        {session.messageCount
                          ? ` · ${session.messageCount} messages`
                          : ""}
                      </span>
                    </span>
                    {age ? (
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {age}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}
        </Card>

        <Card className="overflow-hidden">
          <div className="border-b border-border px-4 py-3">
            <h2 className="text-base font-semibold">Project resources</h2>
            <p className="text-xs text-muted-foreground">
              Open a category to manage its membership.
            </p>
          </div>
          <div className="divide-y divide-border">
            {RESOURCE_SECTIONS.map(({ type, label, icon: Icon }) => (
              <button
                key={type}
                type="button"
                className="flex min-h-12 w-full items-center gap-3 px-4 py-2 text-left hover:bg-accent/40"
                onClick={() => onManageType(type)}
              >
                <Icon className="h-4 w-4 text-brand-icon" />
                <span className="flex-1 text-sm">{label}</span>
                <Badge variant="secondary">{metricValue(project, type)}</Badge>
                <ChevronRight className="h-4 w-4 text-muted-foreground" />
              </button>
            ))}
          </div>
        </Card>
      </div>
    </>
  );
}

function ProjectHeaderEditor({
  project,
  projects,
  gateway,
  editable,
}: {
  project: Project;
  projects: Project[];
  gateway: ReturnType<typeof useGateway>;
  editable: boolean;
}) {
  const [editingName, setEditingName] = useState(false);
  const [editingDescription, setEditingDescription] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState(project.name);
  const [descriptionDraft, setDescriptionDraft] = useState(
    project.description ?? "",
  );
  const [savingField, setSavingField] = useState<
    "name" | "description" | "avatar" | null
  >(null);

  useEffect(() => {
    setEditingName(false);
    setEditingDescription(false);
    setNameDraft(project.name);
    setDescriptionDraft(project.description ?? "");
  }, [editable, project.description, project.id, project.name]);

  const normalisedName = nameDraft.trim().toLocaleLowerCase();
  const duplicateName = Boolean(
    normalisedName &&
      projects.some(
        (candidate) =>
          candidate.id !== project.id &&
          candidate.name.trim().toLocaleLowerCase() === normalisedName,
      ),
  );

  const reportError = useCallback((error: unknown) => {
    toast.error(
      error instanceof Error && error.message === "project_name_exists"
        ? "A project with this name already exists."
        : error instanceof Error
          ? error.message
          : "Failed to update project.",
    );
  }, []);

  const cancelName = () => {
    setNameDraft(project.name);
    setEditingName(false);
  };
  const cancelDescription = () => {
    setDescriptionDraft(project.description ?? "");
    setEditingDescription(false);
  };

  const startEditingName = () => {
    cancelDescription();
    setNameDraft(project.name);
    setEditingName(true);
  };

  const startEditingDescription = () => {
    cancelName();
    setDescriptionDraft(project.description ?? "");
    setEditingDescription(true);
  };

  const saveName = async () => {
    const name = nameDraft.trim();
    if (!name || duplicateName) return;
    setSavingField("name");
    try {
      await updateProject(gateway, project.id, { name });
      await projectsMonitor.refresh();
      setEditingName(false);
      toast.success("Project name updated.");
    } catch (error) {
      reportError(error);
    } finally {
      setSavingField(null);
    }
  };

  const saveDescription = async () => {
    const description = descriptionDraft.trim();
    setSavingField("description");
    try {
      await updateProject(gateway, project.id, { description });
      await projectsMonitor.refresh();
      setEditingDescription(false);
      toast.success("Project description updated.");
    } catch (error) {
      reportError(error);
    } finally {
      setSavingField(null);
    }
  };

  const saveAvatar = useCallback(async (
    avatar: Exclude<ProjectAvatar, { kind: "image" }>,
  ): Promise<boolean> => {
    setSavingField("avatar");
    try {
      await setProjectAvatar(gateway, project.id, avatar);
      await projectsMonitor.refresh();
      toast.success("Project avatar updated.");
      return true;
    } catch (error) {
      reportError(error);
      return false;
    } finally {
      setSavingField(null);
    }
  }, [gateway, project.id, reportError]);

  const uploadAvatar = useCallback(async (image: Blob): Promise<boolean> => {
    setSavingField("avatar");
    try {
      await uploadProjectAvatar(gateway, project.id, image);
      await projectsMonitor.refresh();
      toast.success("Project image updated.");
      return true;
    } catch (error) {
      reportError(error);
      return false;
    } finally {
      setSavingField(null);
    }
  }, [gateway, project.id, reportError]);

  const searchAvatars = useCallback(
    (query: string) => searchProjectAvatarIcons(gateway, query),
    [gateway],
  );

  return (
    // A third column on desktop holds the page's control, New project, where
    // PageHeader's actions sit on every other page; on a phone it takes a row
    // of its own under the description.
    <header className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 md:grid-cols-[auto_minmax(0,1fr)_auto]">
      <div className="row-span-2">
        <ProjectAvatarPicker
          project={project}
          editable={editable}
          onChange={saveAvatar}
          onUpload={uploadAvatar}
          onSearch={searchAvatars}
        />
      </div>
      <div className="min-w-0">
        {editingName && editable && project.id !== DEFAULT_PROJECT_ID ? (
          <div className="max-w-2xl">
            <div className="flex items-center gap-1.5">
              <Input
                aria-label="Project name"
                value={nameDraft}
                onChange={(event) => setNameDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void saveName();
                  if (event.key === "Escape") cancelName();
                }}
                aria-invalid={duplicateName}
                aria-describedby={
                  duplicateName ? "project-header-name-error" : undefined
                }
                className="h-10 min-w-0 flex-1 text-2xl font-semibold"
                autoFocus
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8 shrink-0"
                aria-label="Save project name"
                disabled={
                  savingField !== null || !nameDraft.trim() || duplicateName
                }
                onClick={() => void saveName()}
              >
                {savingField === "name" ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Check className="h-4 w-4" />
                )}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8 shrink-0"
                aria-label="Cancel project name edit"
                disabled={savingField !== null}
                onClick={cancelName}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
            {duplicateName ? (
              <p
                id="project-header-name-error"
                className="mt-1 text-xs text-destructive"
              >
                A project with this name already exists.
              </p>
            ) : null}
          </div>
        ) : (
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
            <h1
              className={cn(
                "truncate text-2xl font-semibold leading-tight",
                editable && project.id !== DEFAULT_PROJECT_ID && "cursor-text",
              )}
              onDoubleClick={
                editable && project.id !== DEFAULT_PROJECT_ID
                  ? startEditingName
                  : undefined
              }
            >
              {project.name}
            </h1>
            {editable && project.id !== DEFAULT_PROJECT_ID ? (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 shrink-0 text-muted-foreground"
                aria-label="Edit project name"
                onClick={startEditingName}
              >
                <Pencil className="h-3.5 w-3.5" />
              </Button>
            ) : null}
            <AssistExplainButton
              prompt={`Explain what a project is in Player One, using "${project.name}" as the example: what it groups together, what changes while it is selected, and when I should make another one.`}
              title={`Help with ${project.name}`}
            />
          </div>
        )}
      </div>

      <div className="mt-1 min-w-0 max-w-3xl">
        <ProjectTreeLine project={project} />
        {editingDescription && editable ? (
          <div className="flex items-start gap-1.5">
            <Textarea
              aria-label="Project description"
              value={descriptionDraft}
              onChange={(event) => setDescriptionDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") cancelDescription();
                if (
                  event.key === "Enter" &&
                  (event.ctrlKey || event.metaKey)
                ) {
                  event.preventDefault();
                  void saveDescription();
                }
              }}
              className="min-h-16 flex-1 resize-y text-sm"
              placeholder="Add a project description"
              autoFocus
            />
            <div className="flex shrink-0 gap-0.5">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8"
                aria-label="Save project description"
                disabled={savingField !== null}
                onClick={() => void saveDescription()}
              >
                {savingField === "description" ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Check className="h-4 w-4" />
                )}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8"
                aria-label="Cancel project description edit"
                disabled={savingField !== null}
                onClick={cancelDescription}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex min-w-0 items-start gap-1.5">
            <p
              className={cn(
                "min-w-0 text-sm text-muted-foreground",
                editable && "cursor-text",
              )}
              onDoubleClick={editable ? startEditingDescription : undefined}
            >
              {project.description || "No description"}
            </p>
            {editable ? (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="-mt-1 h-7 w-7 shrink-0 text-muted-foreground"
                aria-label="Edit project description"
                onClick={startEditingDescription}
              >
                <Pencil className="h-3.5 w-3.5" />
              </Button>
            ) : null}
          </div>
        )}
      </div>

      {editable ? (
        <div className="col-start-2 mt-4 min-w-0">
          <ProjectOverviewParent project={project} />
        </div>
      ) : null}

      <div className="col-start-2 mt-3 flex items-center md:col-start-3 md:row-span-2 md:row-start-1 md:mt-1.5">
        <Button
          type="button"
          size="sm"
          className="h-8 gap-1.5 px-3 text-xs"
          onClick={() => setCreateOpen(true)}
        >
          <Plus aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={2.5} />
          New project
        </Button>
      </div>
      <CreateProjectDialog open={createOpen} onOpenChange={setCreateOpen} />
    </header>
  );
}

function ProjectAdvanced({
  project,
  projects,
  gateway,
  chatTotal,
  onOpenProject,
  onStartReview,
}: {
  project: Project;
  projects: Project[];
  gateway: ReturnType<typeof useGateway>;
  chatTotal: number;
  /** Switches to another project and opens its Overview. */
  onOpenProject: (projectId: string) => void;
  onStartReview: (destination: Project) => void;
}) {
  // Work can't move into the project being deleted or any project under it,
  // which would go with it.
  const excludedIds = useMemo(
    () => [project.id, ...projectDescendants(projects, project.id).map((descendant) => descendant.id)],
    [project.id, projects],
  );
  const destinations = projects.filter((candidate) => !excludedIds.includes(candidate.id));
  const preferredDestination =
    destinations.find((candidate) => candidate.id === DEFAULT_PROJECT_ID) ??
    destinations[0];
  const [destinationId, setDestinationId] = useState(
    preferredDestination?.id ?? "",
  );
  useEffect(() => {
    if (destinations.some((candidate) => candidate.id === destinationId)) return;
    setDestinationId(preferredDestination?.id ?? "");
  }, [destinationId, destinations, preferredDestination?.id]);
  const destination = destinations.find(
    (candidate) => candidate.id === destinationId,
  );

  if (project.id === DEFAULT_PROJECT_ID) {
    return (
      <div className="space-y-6">
        <ProjectAccountPoolsCard project={project} gateway={gateway} />
        <Card className="p-5">
          <h2 className="text-base font-semibold">Default Project</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Default Project is the safe home for unassigned work and cannot be deleted.
          </p>
        </Card>
      </div>
    );
  }

  const resourceTotal = Object.values(project.counts).reduce(
    (total, count) => total + count,
    0,
  );
  // The runtime refuses to delete a project with sub-projects; say so before
  // the review starts rather than at its end.
  const subProjects = projectChildren(projects, project.id);

  return (
    <div className="space-y-6">
      <ProjectAccountPoolsCard project={project} gateway={gateway} />
      <Card className="overflow-hidden border-destructive/30">
      <Notice tone="danger" accent className="mx-5 mt-5">
        <AlertTriangle aria-hidden="true" />
        <h2 className="notice-title">Delete project</h2>
        <NoticeText>
          Deletion is handled as a logged assistant workflow so every item
          can be inspected before anything changes.
        </NoticeText>
      </Notice>
      <div className="space-y-5 p-5">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="rounded-lg border border-border p-3">
            <p className="text-xs text-muted-foreground">Chats to review</p>
            <p className="mt-1 text-2xl font-semibold">{chatTotal}</p>
          </div>
          <div className="rounded-lg border border-border p-3">
            <p className="text-xs text-muted-foreground">Resources to review</p>
            <p className="mt-1 text-2xl font-semibold">{resourceTotal}</p>
          </div>
        </div>
        <div>
          <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Current resource impact
          </p>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {RESOURCE_SECTIONS.map(({ type, label }) => (
              <div
                key={type}
                className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2 text-sm"
              >
                <span className="truncate text-muted-foreground">{label}</span>
                <span className="font-medium">{project.counts[type]}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="space-y-2">
          <Label htmlFor="project-deletion-destination">
            Proposed migration destination
          </Label>
          <ProjectPicker
            id="project-deletion-destination"
            projects={projects}
            excludeIds={excludedIds}
            value={destination?.id}
            onChange={setDestinationId}
            placeholder="Select a project"
            ariaLabel={`Proposed migration destination: ${destination?.name ?? "none chosen"}`}
            triggerClassName="max-w-md"
          />
          <p className="text-xs text-muted-foreground">
            The assistant will still review each item. Shared items can be
            unlinked, owned items can be migrated, and selected items can be
            permanently deleted after explicit confirmation.
          </p>
        </div>

        <div className="rounded-lg border border-border bg-muted/40 p-4 text-sm text-muted-foreground">
          The assistant first inventories chats and every resource type, then
          gives you an itemised plan. It cannot move, unlink, permanently delete,
          or delete the project until you confirm that exact plan in the logged
          conversation.
        </div>

        {subProjects.length > 0 ? (
          <p className="text-sm" data-testid="project-delete-has-sub-projects">
            {project.name} can't be deleted while{" "}
            <SubProjectLinks subProjects={subProjects} onOpenProject={onOpenProject} />{" "}
            {subProjects.length === 1 ? "is" : "are"} under it. Move{" "}
            {subProjects.length === 1 ? "it" : "them"} first with Parent project on{" "}
            {subProjects.length === 1 ? "its" : "each one's"} Overview.
          </p>
        ) : null}

        <Button
          variant="destructive"
          disabled={!destination || subProjects.length > 0}
          onClick={() => destination && onStartReview(destination)}
        >
          Review deletion with assistant
        </Button>
      </div>
    </Card>
    </div>
  );
}

/**
 * The sub-projects in the delete card's refusal, as a list ("Beta GmbH and
 * Europe") whose names each open that project's Overview, where its Parent
 * project field moves it.
 */
function SubProjectLinks({
  subProjects,
  onOpenProject,
}: {
  subProjects: Project[];
  onOpenProject: (projectId: string) => void;
}) {
  // Listed by id, so each element part says which project it is.
  const byId = new Map(subProjects.map((child) => [child.id, child]));
  return (
    <>
      {NAME_LIST.formatToParts(subProjects.map((child) => child.id)).map((part, position) => {
        const child = part.type === "element" ? byId.get(part.value) : undefined;
        if (!child) return <span key={`literal-${position}`}>{part.value}</span>;
        return (
          <Button
            key={child.id}
            type="button"
            variant="link"
            className="h-auto p-0 align-baseline text-sm font-medium underline"
            title={`Open ${child.name}'s Overview`}
            onClick={() => onOpenProject(child.id)}
          >
            {child.name}
          </Button>
        );
      })}
    </>
  );
}

function ProjectMembershipEditor({
  project,
  gateway,
  entities,
  links,
  lockedLinks,
  sections,
  activeType,
  onActiveTypeChange,
  onSkills,
  onRefresh,
}: {
  project: Project;
  gateway: ReturnType<typeof useGateway>;
  entities: Record<MembershipEntityType, EntityItem[]>;
  links: Record<ProjectEntityType, Set<string>>;
  lockedLinks: Record<ProjectEntityType, Set<string>>;
  sections: Array<{ type: MembershipEntityType; label: string }>;
  activeType: MembershipEntityType;
  onActiveTypeChange: (type: MembershipEntityType) => void;
  onSkills?: () => void;
  onRefresh: () => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(ENTITY_PAGE_SIZE);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [working, setWorking] = useState(false);
  const [seededType, setSeededType] = useState(activeType);
  const headingId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  if (seededType !== activeType) {
    setSeededType(activeType);
    setQuery("");
    setVisibleCount(ENTITY_PAGE_SIZE);
    setSelected(new Set());
  }

  const label = typeLabel(activeType);
  const lowerLabel = label.toLocaleLowerCase();
  const singleProject = activeType === "job" || activeType === "scheduled_task";
  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return entities[activeType];
    return entities[activeType].filter(
      (entity) =>
        entity.name.toLocaleLowerCase().includes(needle) ||
        entity.id.toLocaleLowerCase().includes(needle),
    );
  }, [activeType, entities, query]);
  const visible = filtered.slice(0, visibleCount);
  const canLoadMore = visibleCount < filtered.length;
  const loadMore = useCallback(() => {
    setVisibleCount((current) =>
      Math.min(current + ENTITY_PAGE_SIZE, filtered.length),
    );
  }, [filtered.length]);
  useInfiniteSentinel(sentinelRef, listRef, loadMore, canLoadMore);
  const selectableVisible = visible.filter(
    (entity) => !lockedLinks[activeType].has(entity.id),
  );
  const visibleSelected =
    selectableVisible.length > 0 &&
    selectableVisible.every((entity) => selected.has(entity.id));
  const selectedItems = entities[activeType].filter((entity) =>
    selected.has(entity.id),
  );
  // Counted among the rows the table lists, so it can never read more than its total.
  const assignedCount = entities[activeType].filter((entity) =>
    links[activeType].has(entity.id),
  ).length;
  const addable = selectedItems.filter(
    (entity) => !links[activeType].has(entity.id),
  );
  const removable = selectedItems.filter(
    (entity) =>
      links[activeType].has(entity.id) &&
      !lockedLinks[activeType].has(entity.id) &&
      !(singleProject && project.id === DEFAULT_PROJECT_ID),
  );

  const apply = async (items: EntityItem[], action: "link" | "unlink") => {
    if (items.length === 0) return;
    setWorking(true);
    try {
      for (let offset = 0; offset < items.length; offset += ENTITY_PAGE_SIZE) {
        const batch = items.slice(offset, offset + ENTITY_PAGE_SIZE);
        await Promise.all(
          batch.map((entity) =>
            action === "link"
              ? linkEntity(gateway, project.id, activeType, entity.id)
              : unlinkEntity(gateway, project.id, activeType, entity.id),
          ),
        );
      }
      await Promise.all([onRefresh(), projectsMonitor.refresh()]);
      setSelected(new Set());
      toast.success(
        action === "link"
          ? `${items.length} ${items.length === 1 ? "item" : "items"} added.`
          : `${items.length} ${items.length === 1 ? "item" : "items"} removed.`,
      );
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to update project membership.",
      );
    } finally {
      setWorking(false);
    }
  };

  return (
    <ProjectManageShell
      activeSection={activeType}
      sections={sections}
      includeSkills={Boolean(onSkills)}
      links={links}
      onSectionChange={(section) => {
        if (section === "skills") onSkills?.();
        else onActiveTypeChange(section);
      }}
    >
      {sections.map(({ type }) => (
        <TabsContent key={type} value={type} className="mt-5">
          {type === activeType ? (
            <section aria-labelledby={headingId} className="space-y-5" data-testid="project-membership-section">
              <SectionHeader
                headingId={headingId}
                testId="project-section-header"
                title={RESOURCE_SECTION_TITLES[activeType]}
                description={RESOURCE_SECTION_DESCRIPTIONS[activeType]}
                count={
                  <SectionCount value={assignedCount} total={entities[activeType].length} label="assigned" />
                }
              />

              <div className="space-y-4">
                <ProjectListToolbar
                  search={
                    entities[activeType].length > ENTITY_PAGE_SIZE
                      ? {
                          value: query,
                          onChange: (value) => {
                            setQuery(value);
                            setVisibleCount(ENTITY_PAGE_SIZE);
                            setSelected(new Set());
                          },
                          label: `Search ${lowerLabel}`,
                        }
                      : undefined
                  }
                />

                <div className={cn(SECTION_LIST_CLASS, "overflow-hidden")}>
                  <ProjectSelectionControls
                    selectedCount={selected.size}
                    canSelectLoaded={!working && selectableVisible.length > 0 && !visibleSelected}
                    onSelectLoaded={() => {
                      setSelected((current) => {
                        const next = new Set(current);
                        for (const entity of selectableVisible) next.add(entity.id);
                        return next;
                      });
                    }}
                    onClear={() => setSelected(new Set())}
                  >
                    <ProjectSelectionActions
                      pendingAction={working ? "project change" : null}
                      addLabel={singleProject ? "Move selected here" : "Add selected"}
                      addDisabled={working || addable.length === 0}
                      onAdd={() => void apply(addable, "link")}
                      onRemove={
                        !singleProject || project.id !== DEFAULT_PROJECT_ID
                          ? () => void apply(removable, "unlink")
                          : undefined
                      }
                      removeDisabled={working || removable.length === 0}
                    />
                  </ProjectSelectionControls>

                  {filtered.length === 0 ? (
                    <p className="px-4 py-10 text-center text-sm text-muted-foreground">
                      No {lowerLabel} found.
                    </p>
                  ) : (
                    <div className="relative max-h-[min(60dvh,48rem)] overflow-hidden">
                      <div
                        ref={listRef}
                        data-testid="project-membership-list"
                        className="scrollbar-none max-h-[min(60dvh,48rem)] divide-y divide-border overflow-y-auto"
                        onScroll={(event) => {
                          const list = event.currentTarget;
                          if (
                            canLoadMore &&
                            list.scrollHeight -
                              list.scrollTop -
                              list.clientHeight <=
                              200
                          )
                            loadMore();
                        }}
                      >
                        {visible.map((entity) => {
                          const assigned = links[activeType].has(entity.id);
                          const locked = lockedLinks[activeType].has(entity.id);
                          const canRemove =
                            !locked &&
                            !(singleProject && project.id === DEFAULT_PROJECT_ID);
                          return (
                            <div
                              key={entity.id}
                              className="flex min-h-14 items-center gap-3 px-4 py-2 [content-visibility:auto] [contain-intrinsic-size:0_56px]"
                            >
                              <Checkbox
                                checked={selected.has(entity.id)}
                                disabled={working || locked}
                                aria-label={`Select ${entity.name}`}
                                onCheckedChange={(checked) => {
                                  setSelected((current) => {
                                    const next = new Set(current);
                                    if (checked === true) next.add(entity.id);
                                    else next.delete(entity.id);
                                    return next;
                                  });
                                }}
                              />
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-sm font-medium">
                                  {entity.name}
                                </span>
                                <span className="block truncate text-xs text-muted-foreground">
                                  {entity.id}
                                </span>
                              </span>
                              {locked ? (
                                <Badge variant="secondary">All projects</Badge>
                              ) : assigned ? (
                                <Badge variant="secondary">Assigned</Badge>
                              ) : null}
                              {assigned ? (
                                canRemove ? (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    disabled={working}
                                    onClick={() => void apply([entity], "unlink")}
                                  >
                                    Remove
                                  </Button>
                                ) : null
                              ) : (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  disabled={working}
                                  onClick={() => void apply([entity], "link")}
                                >
                                  {singleProject ? "Move here" : "Add"}
                                </Button>
                              )}
                            </div>
                          );
                        })}
                        {canLoadMore ? (
                          <div
                            ref={sentinelRef}
                            className="h-px w-full"
                            aria-hidden="true"
                          />
                        ) : null}
                      </div>
                      <OverlayScrollbar scrollRef={listRef} alwaysVisible />
                    </div>
                  )}
                </div>
              </div>
            </section>
          ) : null}
        </TabsContent>
      ))}
    </ProjectManageShell>
  );
}
