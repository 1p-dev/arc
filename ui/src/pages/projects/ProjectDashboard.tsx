import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import {
  Bot,
  Brain,
  Briefcase,
  CalendarClock,
  Check,
  ChevronRight,
  Contact2,
  FolderKanban,
  HardDrive,
  Loader2,
  MessageSquare,
  Pencil,
  Search,
  Workflow,
  X,
} from "lucide-react";
import { toast } from "sonner";

import PageShell from "@/components/PageShell";
import { OverlayScrollbar } from "@/components/OverlayScrollbar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { formatAge } from "@/components/session-helpers";
import { useGateway } from "@/gateway/hooks";
import {
  useJobList,
  useJobsApi,
  type NamedWorkspace,
  type SessionIndexRow,
} from "@/gateway/jobsApi";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { useCronJobs } from "@/hooks/useCronJobs";
import { useFlows } from "@/hooks/useFlows";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import { PASSTHROUGH_AGENT_ID } from "@/lib/agent-project-policy";
import { cn } from "@/lib/utils";
import { useAgentList, useMemorySystemList } from "@/monitors/hooks";
import { projectsMonitor } from "@/monitors/instances";
import {
  DEFAULT_PROJECT_ID,
  linkEntity,
  listProjectLinks,
  reconcileProjectEntities,
  unlinkEntity,
  updateProject,
  type Project,
  type ProjectEntityType,
} from "@/monitors/projects";

const ENTITY_PAGE_SIZE = 20;
const RECENT_CHAT_LIMIT = 8;

type EntityItem = { id: string; name: string };
type DashboardTab = "overview" | "edit";

const SECTIONS: Array<{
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
];

function emptyEntityLinks(): Record<ProjectEntityType, Set<string>> {
  return {
    agent: new Set(),
    workspace: new Set(),
    memory: new Set(),
    job: new Set(),
    flow: new Set(),
    scheduled_task: new Set(),
    contact_list: new Set(),
  };
}

function typeLabel(type: ProjectEntityType): string {
  return SECTIONS.find((section) => section.type === type)?.label ?? "Items";
}

function metricValue(project: Project, type: ProjectEntityType): number {
  return project.counts[type];
}

function isProjectEntityType(
  value: string | undefined,
): value is ProjectEntityType {
  return SECTIONS.some((section) => section.type === value);
}

export function ProjectDashboard({ project }: { project: Project }) {
  const navigate = useNavigate();
  const { "*": routePath = "" } = useParams<{ "*": string }>();
  const gateway = useGateway();
  const { listNamedWorkspaces, listSessionIndex } = useJobsApi();
  const agents = useAgentList();
  const memories = useMemorySystemList();
  const { jobs } = useJobList({ limit: 1000 });
  const { jobs: scheduledTasks } = useCronJobs();
  const { flows } = useFlows();
  const routeSegments = routePath.split("/").filter(Boolean);
  const activeTab: DashboardTab =
    routeSegments[0] === "edit" ? "edit" : "overview";
  const activeType: ProjectEntityType = isProjectEntityType(routeSegments[1])
    ? routeSegments[1]
    : "agent";
  const canonicalRoute =
    activeTab === "overview" ? "overview" : `edit/${activeType}`;
  const [workspaces, setWorkspaces] = useState<NamedWorkspace[]>([]);
  const [contactLists, setContactLists] = useState<EntityItem[]>([]);
  const [links, setLinks] =
    useState<Record<ProjectEntityType, Set<string>>>(emptyEntityLinks);
  const [lockedLinks, setLockedLinks] =
    useState<Record<ProjectEntityType, Set<string>>>(emptyEntityLinks);
  const [recentChats, setRecentChats] = useState<SessionIndexRow[]>([]);
  const [chatTotal, setChatTotal] = useState(0);
  const [recentLoading, setRecentLoading] = useState(true);

  useEffect(() => {
    if (routePath === canonicalRoute) return;
    navigate(`/projects/${canonicalRoute}`, { replace: true });
  }, [canonicalRoute, navigate, routePath]);

  const refreshLinks = useCallback(async () => {
    try {
      const rows = await listProjectLinks(gateway, project.id);
      const next = emptyEntityLinks();
      const nextLocked = emptyEntityLinks();
      for (const row of rows) {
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
    void listNamedWorkspaces()
      .then(setWorkspaces)
      .catch(() => setWorkspaces([]));
  }, [listNamedWorkspaces]);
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
  useOrchestrationEvents(
    useCallback(
      (event) => {
        if (event.type === "session_index.updated") void refreshRecentChats();
      },
      [refreshRecentChats],
    ),
  );

  const entities = useMemo<Record<ProjectEntityType, EntityItem[]>>(
    () => ({
      agent: agents
        .filter((agent) => agent.id !== PASSTHROUGH_AGENT_ID)
        .map((agent) => ({
          id: agent.id,
          name: agent.name || agent.identity?.name || agent.id,
        })),
      workspace: workspaces.map((workspace) => ({
        id: workspace.id,
        name: workspace.name,
      })),
      memory: memories.map((memory) => ({
        id: memory.slug,
        name: memory.title || memory.slug,
      })),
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
    }),
    [agents, contactLists, flows, jobs, memories, scheduledTasks, workspaces],
  );

  return (
    <PageShell maxWidth="wide">
      <div className="space-y-6">
        <header className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Manage Project
            </p>
            <div className="mt-2 flex items-center gap-2">
              <h1 className="truncate text-xl font-semibold">{project.name}</h1>
              {project.id === DEFAULT_PROJECT_ID ? (
                <Badge variant="secondary">Default</Badge>
              ) : null}
            </div>
            <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
              {project.description || "No description"}
            </p>
          </div>
          <Button
            variant="outline"
            onClick={() => navigate(`/projects/edit/${activeType}`)}
          >
            <Pencil className="h-4 w-4" />
            Edit project
          </Button>
        </header>

        <Tabs
          value={activeTab}
          onValueChange={(value) =>
            navigate(
              value === "overview"
                ? "/projects/overview"
                : `/projects/edit/${activeType}`,
            )
          }
        >
          <TabsList variant="underline">
            <TabsTrigger variant="underline" value="overview">
              Overview
            </TabsTrigger>
            <TabsTrigger variant="underline" value="edit">
              Edit
            </TabsTrigger>
          </TabsList>
          <TabsContent value="overview" className="space-y-6">
            <ProjectOverview
              project={project}
              chatTotal={chatTotal}
              recentChats={recentChats}
              recentLoading={recentLoading}
              onOpenChat={(key) =>
                navigate(`/chat/${key.replaceAll(":", "/")}`)
              }
              onManageType={(type) => {
                navigate(`/projects/edit/${type}`);
              }}
            />
          </TabsContent>
          <TabsContent value="edit" className="space-y-6">
            <ProjectDetailsEditor project={project} gateway={gateway} />
            <ProjectMembershipEditor
              project={project}
              gateway={gateway}
              entities={entities}
              links={links}
              lockedLinks={lockedLinks}
              activeType={activeType}
              onActiveTypeChange={(type) => navigate(`/projects/edit/${type}`)}
              onRefresh={refreshLinks}
            />
          </TabsContent>
        </Tabs>
      </div>
    </PageShell>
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
            {SECTIONS.map(({ type, label, icon: Icon }) => (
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

function ProjectDetailsEditor({
  project,
  gateway,
}: {
  project: Project;
  gateway: ReturnType<typeof useGateway>;
}) {
  const [seededProjectId, setSeededProjectId] = useState(project.id);
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description ?? "");
  const [saving, setSaving] = useState(false);
  if (seededProjectId !== project.id) {
    setSeededProjectId(project.id);
    setName(project.name);
    setDescription(project.description ?? "");
  }

  const save = async () => {
    if (!name.trim()) return;
    setSaving(true);
    try {
      await updateProject(gateway, project.id, {
        name: name.trim(),
        description: description.trim(),
      });
      await projectsMonitor.refresh();
      toast.success("Project details updated.");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to update project.",
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="p-4">
      <div className="mb-4">
        <h2 className="text-base font-semibold">Project details</h2>
        <p className="text-xs text-muted-foreground">
          Keep the project easy to identify in selectors and exports.
        </p>
      </div>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)_auto] lg:items-end">
        <div className="space-y-2">
          <Label htmlFor="project-dashboard-name">Name</Label>
          <Input
            id="project-dashboard-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="project-dashboard-description">Description</Label>
          <Textarea
            id="project-dashboard-description"
            className="min-h-10 resize-none"
            rows={1}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        </div>
        <Button disabled={saving || !name.trim()} onClick={() => void save()}>
          {saving ? "Saving..." : "Save details"}
        </Button>
      </div>
    </Card>
  );
}

function ProjectMembershipEditor({
  project,
  gateway,
  entities,
  links,
  lockedLinks,
  activeType,
  onActiveTypeChange,
  onRefresh,
}: {
  project: Project;
  gateway: ReturnType<typeof useGateway>;
  entities: Record<ProjectEntityType, EntityItem[]>;
  links: Record<ProjectEntityType, Set<string>>;
  lockedLinks: Record<ProjectEntityType, Set<string>>;
  activeType: ProjectEntityType;
  onActiveTypeChange: (type: ProjectEntityType) => void;
  onRefresh: () => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(ENTITY_PAGE_SIZE);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [working, setWorking] = useState(false);
  const [seededType, setSeededType] = useState(activeType);
  const searchInputRef = useRef<HTMLInputElement>(null);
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
    <Card className="overflow-hidden">
      <div className="border-b border-border px-4 py-4">
        <h2 className="text-base font-semibold">Project membership</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          Search and update resources in manageable batches. Jobs and scheduled
          tasks move between projects.
        </p>
      </div>
      <Tabs
        value={activeType}
        onValueChange={(value) =>
          onActiveTypeChange(value as ProjectEntityType)
        }
      >
        <div className="border-b border-border px-4 pt-3">
          <TabsList variant="underline">
            {SECTIONS.map(({ type, label: sectionLabel }) => (
              <TabsTrigger key={type} variant="underline" value={type}>
                {sectionLabel}
                <Badge variant="secondary" className="ml-2">
                  {links[type].size}
                </Badge>
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        {SECTIONS.map(({ type }) => (
          <TabsContent key={type} value={type} className="m-0">
            {type === activeType ? (
              <>
                <div className="flex flex-col gap-3 border-b border-border p-4 lg:flex-row lg:items-center lg:justify-between">
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    {entities[activeType].length > ENTITY_PAGE_SIZE ? (
                      <div className="relative w-full max-w-md">
                        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                        <Input
                          ref={searchInputRef}
                          value={query}
                          onChange={(event) => {
                            setQuery(event.target.value);
                            setVisibleCount(ENTITY_PAGE_SIZE);
                            setSelected(new Set());
                          }}
                          placeholder={`Search ${lowerLabel}...`}
                          className={cn("pl-9", query ? "pr-11" : null)}
                        />
                        {query ? (
                          <button
                            type="button"
                            aria-label={`Clear ${lowerLabel} search`}
                            className="absolute right-0 top-0 flex h-10 w-11 items-center justify-center"
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => {
                              setQuery("");
                              setVisibleCount(ENTITY_PAGE_SIZE);
                              setSelected(new Set());
                              searchInputRef.current?.focus();
                            }}
                          >
                            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-muted text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
                              <X className="h-3.5 w-3.5" />
                            </span>
                          </button>
                        ) : null}
                      </div>
                    ) : (
                      <p className="text-sm text-muted-foreground">
                        {entities[activeType].length} {lowerLabel}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="outline"
                      disabled={working || addable.length === 0}
                      onClick={() => void apply(addable, "link")}
                    >
                      {working ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Check className="h-4 w-4" />
                      )}
                      {singleProject ? "Move selected here" : "Add selected"}
                    </Button>
                    {!singleProject || project.id !== DEFAULT_PROJECT_ID ? (
                      <Button
                        variant="outline"
                        disabled={working || removable.length === 0}
                        onClick={() => void apply(removable, "unlink")}
                      >
                        Remove selected
                      </Button>
                    ) : null}
                  </div>
                </div>

                {filtered.length === 0 ? (
                  <p className="py-14 text-center text-sm text-muted-foreground">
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
                      <div className="sticky top-0 z-10 flex min-h-11 items-center gap-3 bg-muted px-4 text-xs text-muted-foreground">
                        <Checkbox
                          checked={visibleSelected}
                          disabled={working || selectableVisible.length === 0}
                          aria-label={`Select all loaded ${lowerLabel}`}
                          onCheckedChange={(checked) => {
                            setSelected((current) => {
                              const next = new Set(current);
                              for (const entity of selectableVisible) {
                                if (checked === true) next.add(entity.id);
                                else next.delete(entity.id);
                              }
                              return next;
                            });
                          }}
                        />
                        <span className="flex-1">Select loaded</span>
                        <span>{links[activeType].size} assigned</span>
                      </div>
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
                    <OverlayScrollbar scrollRef={listRef} />
                  </div>
                )}
              </>
            ) : null}
          </TabsContent>
        ))}
      </Tabs>
    </Card>
  );
}
