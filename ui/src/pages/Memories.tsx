import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { AlertTriangle, Brain, Check, ChevronLeft, Copy, Eye, FileText, FolderOpen, Loader2, Lock, MessageCircle, Pause, Pencil, Plus, RefreshCw, Trash2, Upload, X, Archive, Search as SearchIcon } from "lucide-react";
import ReactMarkdown from "react-markdown";
import { OUTSIDE_LINK_COMPONENTS } from "@/components/markdown/outside-links";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { useNewMemorySpace } from "@/hooks/useNewMemorySpace";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { RowActionsContextMenu, type RowAction } from "@/components/RowActionsMenu";
import { toast } from "sonner";
import { GatewayContext } from "@/gateway/store";
import {
  useJobsApi,
  type ContextSearchHit,
  type NamedWorkspaceDetail,
  type WorkspaceRemote,
} from "@/gateway/jobsApi";
import {
  type FoldProject,
  type FoldRuntimeHealth,
  type FoldRuntimeItem,
  type FoldRuntimeRange,
  type FoldRuntimeUsage,
  type FoldStatus,
  type MemorySystemFoldStatus,
  describeFoldSkipReasons,
  useFoldApi,
} from "@/gateway/foldApi";
import {
  FOLD_WAITING_FOR_AI_ACCOUNT_REASON,
  FoldIndexProgress,
  FoldNotAnsweringHint,
  FoldPausedNote,
  FoldResumeButton,
  FoldStatusBadge,
  FoldUsageSummary,
  FullReindexDialog,
  PauseIndexingDialog,
  foldBindingPresentation,
  foldHealthIsPaused,
  foldTabNotAnsweringHintShows,
  foldTabServerNotAnswering,
  foldTabWaitingForAiAccount,
  formatFoldDate,
  formatFoldTokens,
  memoryRuntimeHealth,
} from "@/components/fold/FoldRuntimeUi";
import { FoldUnindexedStrip } from "@/components/fold/FoldUnindexedStrip";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import WorkspaceExplorer, { type WorkspaceExplorerHandle } from "@/components/workspace/WorkspaceExplorer";
import { PageWithTabs } from "@/components/panels/PageWithTabs";
import { cn } from "@/lib/utils";
import { defineAssist } from "@/site-assist/schema";
import {
  useAssistDefinition,
  useAssistDefinitions,
} from "@/site-assist/SiteAssistContext";
import { AssistExplainButton, AssistPromptButton } from "@/site-assist/AssistPrompt";
import { useMemorySystemList, useMemorySystemsMonitor } from "@/monitors/hooks";
import { useGatewayStatus } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { useProject } from "@/contexts/ProjectContext";
import { useProjectLinksState } from "@/hooks/useProjectLinks";
import { memorySystemMatchesProject } from "@/lib/memory-scope";
import { EMPTY_STATE_BUTTON_SIZE, ProjectScopedEmptyState } from "@/components/ProjectScopedEmptyState";
import { memorySpacesKind } from "@/components/projects/add-existing-kinds";
import { useAddExisting } from "@/components/projects/AddExistingSheet";
import { EntityProjectsTab } from "@/components/projects/EntityProjectsTab";
import { ConnectedMemoryCard } from "@/components/memory-providers/ConnectedMemoryCard";
import { ConnectedMemoryManager } from "@/components/memory-providers/ConnectedMemories";
import { CopySpaceAction } from "@/components/memory-providers/copy/CopySpaceAction";
import { CopySpaceStatus } from "@/components/memory-providers/copy/CopySpaceStatus";
import { MemorySpaceFilters } from "@/components/memory-providers/MemorySpaceFilters";
import { CHIP_BASE, CHIP_OUTLINE } from "@/components/chat/model-picker/pickerStyles";
import { SpaceKindChip } from "@/components/memory-providers/SpaceKindChip";
import { SpaceTitleEditor } from "@/components/memory-providers/SpaceTitleEditor";
import { useMemoryAccounts } from "@/gateway/memoryAccountsApi";
import {
  ALL,
  filterEntries,
  instanceKind,
  kindOptions,
  kindTotal,
  memoryInProject,
  spaceEntries,
  tagOptions,
  type Audience,
} from "@/lib/memory-spaces-list";
import {
  deleteMemorySystem,
  getGlobalMemoryAccess,
  getMemorySystem,
  listTrashedMemorySystems,
  memorySystemsContextSearch,
  purgeTrashedMemorySystem,
  scanMemorySystems,
  setMemorySystemFoldProject,
  setMemorySystemSettings,
  setGlobalMemoryAccess,
  triggerSleep,
  type AccessJson,
  type GlobalMemoryAccess,
  type MemorySystemDetail,
  type MemorySystemRow,
  type MemorySystemSettings,
  type TrashedMemorySystem,
} from "@/monitors/memory-systems";
import { Notice, NoticeText, NoticeTitle, noticeClassName } from "@/components/ui/notice";

const MEMORIES_ASSIST_DEF = defineAssist({
  id: "manage-memories",
  title: "Memories",
  coverage: {
    level: "partial",
    notes:
      "Saving, searching and inspecting memories are supported; browsing, hand-editing, restoring and removing " +
      "individual entries or Spaces are done on the page.",
  },
  summary:
    "The Memories page is one list of every memory space in the selected project: this instance's own Memory Spaces " +
    "(agent-owned and shared) and the memories connected from a memory account, each labelled with the kind it is kept " +
    "as, with audience, kind and tag filters, search, creation, rescan and recoverable trash. Open a Memory Space for " +
    "its contracts, files, Fold search indexing, access, sleep settings and project connections; open a connected " +
    "memory for where it is kept, the level held, who pays, why it is used and its projects. Under the list, Connect " +
    "a memory from an account and Add a memory provider. The page updates live as memories and Spaces change.",
  skills: ["ui-memories"],
  panel: {
    title: "Memories",
    placeholder: "Ask about what your assistant remembers…",
    greeting: "I can save something for your assistant to remember, or tell you what an agent already knows.",
  },
  prompts: [
    {
      id: "remember-this",
      label: "Remember something",
      mode: "draft",
      prompt: "Remember this for me: ",
    },
    {
      id: "what-remembered",
      label: "What does my assistant remember?",
      prompt:
        "Summarise what my assistant currently remembers, and flag anything that looks out of date or wrong.",
    },
  ],
});

type MemoryDetailTab =
  | "readme"
  | "read"
  | "write"
  | "files"
  | "fold"
  | "access"
  | "sleep"
  | "projects";

const MEMORY_DETAIL_TAB_LABELS: Record<MemoryDetailTab, string> = {
  readme: "Readme",
  read: "Read",
  write: "Write",
  files: "Files",
  fold: "Fold",
  access: "Access",
  sleep: "Sleep",
  projects: "Projects",
};

function isMemoryDetailTab(value: string | undefined): value is MemoryDetailTab {
  return Boolean(value && value in MEMORY_DETAIL_TAB_LABELS);
}

const MEMORY_DETAIL_ASSIST_DEFS = [
  defineAssist({
    id: "memory-space-readme",
    title: "Memory Space: Readme",
    coverage: {
      level: "partial",
      notes: "The assistant can explain and inspect the Space; editing this contract is done on the page.",
    },
    summary:
      "The Readme tab is the identity and purpose of this Memory Space. Its first heading is the display title. " +
      "The page can edit the contract when the Space has a registered backing Workspace.",
    skills: ["ui-memories"],
    prompts: [
      {
        id: "explain-memory-space",
        label: "Explain this Memory Space",
        prompt: "Explain this Memory Space's purpose and flag anything unclear or out of date.",
      },
    ],
  }),
  defineAssist({
    id: "memory-space-read",
    title: "Memory Space: Read guidance",
    coverage: {
      level: "partial",
      notes: "The assistant can explain when this Space should be used; editing the guidance is done on the page.",
    },
    summary:
      "The Read tab says what belongs in this Space, when agents should remember it here and when recalling it may help.",
    skills: ["ui-memories"],
    prompts: [
      {
        id: "review-read-policy",
        label: "Review the use guidance",
        prompt: "Review when agents should use this Memory Space and suggest any useful corrections.",
      },
    ],
  }),
  defineAssist({
    id: "memory-space-write",
    title: "Memory Space: Write guidance",
    coverage: {
      level: "partial",
      notes: "The assistant can explain the intake and note guidance; editing it is done on the page.",
    },
    summary:
      "The Write tab shows where new notes or retained sources land, what a useful note must contain and any safety restrictions.",
    skills: ["ui-memories"],
    prompts: [
      {
        id: "review-write-policy",
        label: "Review the write guidance",
        prompt: "Review this Memory Space's intake and note guidance and suggest any useful corrections.",
      },
    ],
  }),
  defineAssist({
    id: "memory-space-files",
    title: "Memory Space: Files",
    coverage: {
      level: "partial",
      notes: "The assistant can save and search memories; browsing and hand-editing individual files is done here.",
    },
    summary:
      "The Files tab browses the durable content behind this Memory Space, including inbox entries, retained " +
      "sources, concepts and dated records. It shows the files, while normal new memories follow the Space's " +
      "write contract and are consolidated by Engram sleep.",
    skills: ["ui-memories"],
    prompts: [
      {
        id: "find-memory-file",
        label: "Find something in these files",
        mode: "draft",
        prompt: "Find the material in this Memory Space about: ",
      },
    ],
  }),
  defineAssist({
    id: "memory-space-fold",
    title: "Memory Space: Fold",
    coverage: { level: "full" },
    summary:
      "The Fold tab shows this Memory Space's search index, indexing health, recent token usage and controls. " +
      "It also runs the same semantic recall agents use, scoped to this Memory Space.",
    skills: ["ui-memories", "ui-fold"],
    prompts: [
      {
        id: "search-memory-space",
        label: "Search this Memory Space",
        mode: "draft",
        prompt: "Search this Memory Space for: ",
      },
    ],
  }),
  defineAssist({
    id: "memory-space-access",
    title: "Memory Space: Access",
    coverage: {
      level: "partial",
      notes:
        "The assistant can explain and inspect access. Operator-only or global changes still require deliberate confirmation.",
    },
    summary:
      "The Access tab controls who can use or update this Memory Space, including audience, agent ownership and " +
      "global access. Access to the Space and access to its backing Workspace are related but distinct.",
    skills: ["ui-memories"],
    prompts: [
      {
        id: "explain-memory-access",
        label: "Who can use this memory?",
        prompt: "Explain who can currently use or update this Memory Space and any important limits.",
      },
    ],
  }),
  defineAssist({
    id: "memory-space-sleep",
    title: "Memory Space: Sleep",
    coverage: {
      level: "partial",
      notes:
        "The assistant can inspect and change ordinary sleep settings; active runs and operator-only safety recovery have their own controls.",
    },
    summary:
      "The Sleep tab controls how this Memory Space consolidates its inbox into durable knowledge. It shows the " +
      "inbox count, last run, schedule and thresholds, and can start or follow a sleep run.",
    skills: ["ui-memories"],
    prompts: [
      {
        id: "check-memory-sleep",
        label: "Check memory sleep",
        prompt: "Check this Memory Space's sleep health and settings, and explain anything that needs attention.",
      },
    ],
  }),
  defineAssist({
    id: "memory-space-projects",
    title: "Memory Space: Projects",
    coverage: {
      level: "partial",
      notes:
        "Project connections can be inspected and managed with the project context tools when this agent has operator access.",
    },
    summary:
      "The Projects tab controls which projects can use this shared Memory Space and whether each project may only " +
      "use it or may also update it. Agent-owned Spaces follow their owner.",
    skills: ["ui-memories"],
    prompts: [
      {
        id: "explain-memory-projects",
        label: "Explain project access",
        prompt: "Explain which projects use this Memory Space and what each project is allowed to do.",
      },
    ],
  }),
] as const;

export default function Memories() {
  useAssistDefinition(MEMORIES_ASSIST_DEF, "page");
  const gw = useContext(GatewayContext);
  const navigate = useNavigate();
  const foldApi = useFoldApi();
  const newSpace = useNewMemorySpace();
  const systems = useMemorySystemList();
  const accounts = useMemoryAccounts();
  const {
    projects,
    enabled: projectsEnabled,
    ready: projectScopeReady,
    allProjects,
    scopeProjectId,
  } = useProject();
  const { membership: projectLinks, ready: projectLinksReady, reload: reloadProjectLinks } = useProjectLinksState("memory");
  const { membership: agentProjectLinks, ready: agentProjectLinksReady } = useProjectLinksState("agent");
  const concreteProjectScope = projectsEnabled && !allProjects && scopeProjectId !== undefined;
  const resourceScopeReady = projectScopeReady
    && (!concreteProjectScope || (projectLinksReady && agentProjectLinksReady));
  const projectSystems = useMemo(
    () => !resourceScopeReady
      ? []
      : concreteProjectScope
      ? systems.filter(
          (system) =>
            memorySystemMatchesProject(
              system,
              projectLinks,
              agentProjectLinks,
              scopeProjectId,
            ),
        )
      : systems,
    [agentProjectLinks, concreteProjectScope, projectLinks, resourceScopeReady, scopeProjectId, systems],
  );
  const { loading } = useMemorySystemsMonitor();
  const scopedLoading = loading || !resourceScopeReady || accounts.isLoading;
  // Selected system is driven by the URL (/manage/memories/:slug) so an agent
  // can deep-link an operator straight to their memory system.
  const { slug: routeSlug, tab: routeTab } = useParams<{ slug: string; tab: string }>();
  const activeDetailTab = isMemoryDetailTab(routeTab) ? routeTab : "readme";
  const [foldSnapshots, setFoldSnapshots] = useState<
    Map<string, { item: FoldRuntimeItem; health?: FoldRuntimeHealth }>
  >(new Map());
  const [trashOpen, setTrashOpen] = useState(false);
  const [rescanning, setRescanning] = useState(false);
  const { query: search } = useHeaderSearch();
  const [filter, setFilter] = useState<Audience>("all");
  const [kind, setKind] = useState(ALL);
  const [tag, setTag] = useState(ALL);
  const [openedMemory, setOpenedMemory] = useState<string | null>(null);

  useEffect(() => {
    if (!routeSlug || !routeTab || isMemoryDetailTab(routeTab)) return;
    navigate(`/manage/memories/${encodeURIComponent(routeSlug)}`, { replace: true });
  }, [navigate, routeSlug, routeTab]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const inventory = await foldApi.listRuntime();
        const health = inventory.items.length
          ? await foldApi.getRuntimeHealth(inventory.items.map((item) => item.runtime_id))
          : { items: [], unavailable: 0 };
        if (cancelled) return;
        const healthById = new Map(health.items.map((row) => [row.runtime_id, row]));
        const next = new Map<string, { item: FoldRuntimeItem; health?: FoldRuntimeHealth }>();
        for (const item of inventory.items) {
          for (const memory of item.associations.memory_spaces) {
            next.set(memory.slug, { item, health: healthById.get(item.runtime_id) });
          }
        }
        setFoldSnapshots(next);
      } catch {
        // The list remains useful when Fold is temporarily unavailable.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [foldApi]);

  // Hooks MUST run on every render — keep them above the early returns
  // below or React unmounts the tree and the page goes blank when the
  // operator drills into a memory.
  // One list: this instance's Memory Spaces and the memories connected from an account, each with its kind.
  const entries = useMemo(
    () =>
      spaceEntries(
        projectSystems,
        (accounts.data?.memories ?? []).filter((memory) => !concreteProjectScope || memoryInProject(memory, scopeProjectId)),
        instanceKind(accounts.data?.accounts),
      ),
    [accounts.data, concreteProjectScope, projectSystems, scopeProjectId],
  );
  const kinds = useMemo(() => new Set(entries.map((entry) => entry.kind)), [entries]);
  const tagsPresent = useMemo(() => new Set(entries.flatMap((entry) => (entry.type === "instance" ? entry.system.categories ?? [] : []))), [entries]);
  // A chosen kind or tag that nothing carries any more (the last one disconnected) goes back to All, in this render,
  // so it does not come back by itself when another is connected later.
  if (kind !== ALL && !kinds.has(kind)) setKind(ALL);
  if (tag !== ALL && !tagsPresent.has(tag)) setTag(ALL);
  const filters = { audience: filter, kind, tag, query: search };
  const filtered = useMemo(() => filterEntries(entries, filters), [entries, filters.audience, filters.kind, filters.tag, filters.query]); // eslint-disable-line react-hooks/exhaustive-deps -- filters is rebuilt each render from these four
  const projectName = useMemo(() => {
    const names = new Map(projects.map((project) => [project.id, project.name]));
    return (id: string) => names.get(id) ?? id;
  }, [projects]);

  async function rescan() {
    setRescanning(true);
    try {
      // Reconcile every workspace that currently hosts a system — picks up
      // hand-edits on disk (e.g. a changed README title) and removed systems.
      const paths = Array.from(new Set(systems.map((s) => s.workspace_path).filter(Boolean)));
      const report = await scanMemorySystems(gw, paths);
      toast.success("Rescanned memory systems", {
        description: `${report.registered.length} reconciled from disk${report.errors?.length ? ` · ${report.errors.length} error(s)` : ""}.`,
      });
    } catch (e) {
      toast.error((e as Error)?.message ?? "Rescan failed");
    } finally {
      setRescanning(false);
    }
  }

  const existingSpaces = useMemo(() => memorySpacesKind(systems), [systems]);
  const headerNewRef = useRef<HTMLButtonElement>(null);
  const addExisting = useAddExisting(existingSpaces, {
    makeWith: "New Memory Space",
    onAdded: reloadProjectLinks,
    returnFocus: () => headerNewRef.current,
  });

  if (routeSlug) {
    return (
      <MemoryDetail
        slug={routeSlug}
        activeTab={activeDetailTab}
        onTabChange={(tab) =>
          navigate(
            tab === "readme"
              ? `/manage/memories/${encodeURIComponent(routeSlug)}`
              : `/manage/memories/${encodeURIComponent(routeSlug)}/${tab}`,
          )
        }
        onBack={() => navigate("/manage/memories")}
      />
    );
  }

  if (trashOpen) {
    return <TrashView onBack={() => setTrashOpen(false)} />;
  }

  // A project with no Memory Spaces: the empty state's row has a New Memory Space of its own, so the toolbar's New
  // goes while it shows, at every width, and a phone is not shown two. In All projects the row asks for a project
  // instead, and the toolbar's New stays.
  const projectEmpty = entries.length === 0 && !scopedLoading && projectsEnabled;
  const emptyHasNew = projectEmpty && !allProjects;
  const totalCount = entries.length;
  const internalCount = projectSystems.filter((s) => s.audience === "internal").length;
  const publicCount = projectSystems.filter((s) => s.audience === "public").length;

  return (
    <PageShell>
      <div className="space-y-6">
        {/* PageHeader, not a hand-rolled copy of it: its wrap + basis pair is
            what stops the tiles crushing the title into a one-word-per-line
            column when the assist panel narrows the page. */}
        <PageHeader
          icon={Brain}
          title="Memories"
          description={
            <>
              Storage spaces this installation can read from and write to. Each memory system has its own
              contract: who reads it, who writes, how content is filed.{" "}
              <span className="text-foreground font-medium">Internal</span> memories stay private to
              your installation; <span className="text-foreground font-medium">public</span> ones are
              surfaced to bots, customers, and the world.
            </>
          }
          titleAction={
            <AssistExplainButton
              prompt="Explain what Memory Spaces are in Arc: what they store, how internal and public memories differ, and when I should make a new one."
              title="Help with memories"
            />
          }
        />

        {/* Their own row in equal columns, rather than bunched against the right
            edge of the header: three counts of the same kind read as one set,
            and at equal width none looks more important than the others.

            auto-fit, not grid-cols-3 with breakpoints: what contracts here is
            the CONTAINER (the assist panel opening, a resized window), while the
            viewport a breakpoint would read stays wide. auto-fit measures the
            space actually available, so the row drops to two columns and then
            one on its own, and the tiles stay equal and left-aligned at every
            width instead of squeezing to a sliver. */}
        <div className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-2 sm:gap-3">
          <StatTile label="TOTAL MEMORIES" value={totalCount} hint="every kind of space" />
          <StatTile label="INTERNAL" value={internalCount} hint="private to this installation" />
          <StatTile label="PUBLIC" value={publicCount} hint="visible to bots & customers" />
        </div>

        {/* Filter pills + Trash / New — kept on a single line on mobile by
            tightening padding + button labels (icon-only Trash on mobile). */}
        <div className="flex items-center justify-between gap-2 sm:gap-3 flex-nowrap">
          <Tabs value={filter} onValueChange={(v) => setFilter(v as Audience)}>
            <TabsList className="h-8 sm:h-10 p-0.5 sm:p-1">
              <TabsTrigger value="all" className="px-2 sm:px-3 py-1 text-xs sm:text-sm">All</TabsTrigger>
              <TabsTrigger value="internal" className="px-2 sm:px-3 py-1 text-xs sm:text-sm">Internal</TabsTrigger>
              <TabsTrigger value="public" className="px-2 sm:px-3 py-1 text-xs sm:text-sm">Public</TabsTrigger>
            </TabsList>
          </Tabs>
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <Button variant="outline" size="sm" onClick={rescan} disabled={rescanning} aria-label="Rescan" className="px-2 sm:px-3 h-8 sm:h-9" title="Reconcile from disk">
              <RefreshCw className={cn("w-3.5 h-3.5 sm:w-4 sm:h-4 sm:mr-2", rescanning && "animate-spin")} />
              <span className="hidden sm:inline">Rescan</span>
            </Button>
            <Button variant="outline" size="sm" onClick={() => setTrashOpen(true)} aria-label="Trash" className="px-2 sm:px-3 h-8 sm:h-9">
              <Archive className="w-3.5 h-3.5 sm:w-4 sm:h-4 sm:mr-2" />
              <span className="hidden sm:inline">Trash</span>
            </Button>
            {emptyHasNew ? null : (
              <Button ref={headerNewRef} size="sm" onClick={newSpace.start} disabled={newSpace.busy} className="px-2 sm:px-3 h-8 sm:h-9">
                <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4 sm:mr-2" />
                <span className="text-xs sm:text-sm">New</span>
              </Button>
            )}
          </div>
        </div>

        {/* States */}
        {projectEmpty && (
          <ProjectScopedEmptyState
            icon={Brain}
            noun="memories"
            makes
            actions={(
              <>
                <Button size={EMPTY_STATE_BUTTON_SIZE} onClick={newSpace.start} disabled={newSpace.busy}>
                  <Plus aria-hidden className="h-4 w-4" />
                  New Memory Space
                </Button>
                {addExisting.button}
              </>
            )}
          />
        )}
        <MemorySpaceFilters
          kinds={kindOptions(entries, filters)}
          allCount={kindTotal(entries, filters)}
          kind={filters.kind}
          onKind={setKind}
          tags={tagOptions(entries, filters)}
          tag={filters.tag}
          onTag={setTag}
        />
        {entries.length === 0 && !scopedLoading && !projectsEnabled && <EmptyState />}
        {entries.length > 0 && filtered.length === 0 && (
          <div className="rounded-2xl border border-dashed border-border bg-card/40 px-6 py-10 text-center">
            <p className="text-sm font-medium">No memories match this filter</p>
            <p className="text-xs text-muted-foreground mt-1">Try a different tab or clear the search.</p>
          </div>
        )}

        {/* Card grid (Figma: 4 columns on xl, responsive down) */}
        {filtered.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
            {filtered.map((entry) =>
              entry.type === "instance" ? (
                <MemoryCard
                  key={entry.key}
                  system={entry.system}
                  kind={entry.kind}
                  fold={foldSnapshots.get(entry.system.slug)}
                  onTag={setTag}
                  onClick={() => navigate(`/manage/memories/${encodeURIComponent(entry.system.slug)}`)}
                />
              ) : (
                <ConnectedMemoryCard
                  key={entry.key}
                  memory={entry.memory}
                  projectName={projectName}
                  onOpen={() => setOpenedMemory(entry.memory.sourceId)}
                />
              ),
            )}
          </div>
        )}

        {/* Adding a memory from an account, and the card a connected memory's entry opens. */}
        <ConnectedMemoryManager
          opened={accounts.data?.memories.find((memory) => memory.sourceId === openedMemory) ?? null}
          onCloseOpened={() => setOpenedMemory(null)}
          projectName={projectName}
        />
      </div>
      {addExisting.sheet}
    </PageShell>
  );
}

function StatTile({ label, value, hint }: { label: string; value: number; hint: string }) {
  return (
    <Card className="rounded-2xl border-border shadow-sm px-3 sm:px-4 py-2.5 sm:py-3 min-w-0">
      <div className="text-[10px] font-semibold tracking-wider uppercase text-muted-foreground truncate">{label}</div>
      <div className="text-2xl font-semibold leading-tight mt-1 tabular-nums">{value}</div>
      <div className="text-[10px] sm:text-[11px] text-muted-foreground mt-0.5 leading-snug">{hint}</div>
    </Card>
  );
}

function MemoryCard({
  system,
  kind,
  fold,
  onTag,
  onClick,
}: {
  system: MemorySystemRow;
  /** The kind it is kept as, from the provider that keeps this instance's spaces; null until the runtime has said. */
  kind: string | null;
  fold?: { item: FoldRuntimeItem; health?: FoldRuntimeHealth };
  /** A tag chip chosen: the page filters by it. */
  onTag: (tag: string) => void;
  onClick: () => void;
}) {
  const presentation = foldBindingPresentation(
    fold
      ? ({
          configured: true,
          health: "live",
          runtime: fold.health ?? null,
        } as MemorySystemFoldStatus)
      : null,
  );
  const memoryCount = fold?.health?.memory_count ?? fold?.item.memory_count;
  const lastIndexed = fold?.health?.last_indexed ?? fold?.item.last_indexed;
  return (
    <Card
      className="rounded-2xl border-border p-4 shadow-sm transition-all hover:border-primary/40 hover:shadow-md"
    >
      <button type="button" onClick={onClick} className="block w-full text-left">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-semibold">{system.title ?? system.slug}</h3>
            {system.title && system.title !== system.slug ? (
              <code className="block truncate text-[10px] text-muted-foreground">{system.slug}</code>
            ) : null}
          </div>
          <AudienceBadge audience={system.audience} />
        </div>
        <p className="mt-3 line-clamp-4 min-h-16 text-xs leading-relaxed text-muted-foreground">
          {system.summary ?? system.purpose ?? "No description"}
        </p>
      </button>
      <div className="mb-3 mt-2 flex min-h-[18px] flex-wrap items-center gap-1.5">
        {kind ? <SpaceKindChip kind={kind} /> : null}
        {(system.categories ?? []).slice(0, 3).map((category) => (
          <button
            key={category}
            type="button"
            onClick={() => onTag(category)}
            aria-label={`Show only ${category}`}
            // A touch screen gets a 44px reach without growing the 18px chip.
            className={cn(
              CHIP_BASE,
              CHIP_OUTLINE,
              "relative max-w-full truncate hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              "[@media(pointer:coarse)]:before:absolute [@media(pointer:coarse)]:before:-inset-y-3.5 [@media(pointer:coarse)]:before:inset-x-0 [@media(pointer:coarse)]:before:content-['']",
            )}
          >
            {category}
          </button>
        ))}
      </div>
      <div className="border-t border-border/50 pt-2 text-[11px] text-muted-foreground">
        <div>Updated {formatDate(system.updated_at)}</div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link
            to={`/manage/memories/${encodeURIComponent(system.slug)}/fold`}
            className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md py-1 text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="font-medium">
              Fold · {fold ? presentation.label : "Not connected"}
            </span>
            {memoryCount != null ? <span>{memoryCount.toLocaleString()} memories</span> : null}
            {lastIndexed ? <span>Indexed {formatFoldDate(lastIndexed)}</span> : null}
          </Link>
          {fold?.item.project_id ? (
            <Link
              to={`/admin/fold?project=${encodeURIComponent(fold.item.project_id)}`}
              className="text-[11px] font-medium text-muted-foreground hover:text-primary hover:underline"
            >
              View index
            </Link>
          ) : null}
        </div>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function AudienceBadge({ audience }: { audience: "internal" | "public" }) {
  if (audience === "public") {
    return (
      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700 text-[10px] font-semibold uppercase tracking-wide border border-emerald-200">
        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
        Public
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-muted text-muted-foreground text-[10px] font-semibold uppercase tracking-wide border border-border">
      <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground/60" />
      Internal
    </span>
  );
}

function formatDate(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  } catch {
    return iso;
  }
}

function EmptyState() {
  return (
    <Card className="p-8 border-dashed text-center">
      <p className="text-sm font-medium mb-1">No memory systems yet</p>
      <p className="text-sm text-muted-foreground">
        Memory systems will appear here once they&apos;re registered. Engram gets registered automatically by the
        v0.2.2 upgrade; new systems are registered when you create them.
      </p>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Trash view — lists every `<workspace>/.trash/memory-systems/<slug>-<ts>/`
// across the runtime's workspaces. Per-row "Permanently delete" with a
// confirm modal. Doesn't auto-reload after purge — refetches on the same
// memory-systems updated event the rest of the page listens to.
// ---------------------------------------------------------------------------

function TrashView({ onBack }: { onBack: () => void }) {
  const gw = useContext(GatewayContext);
  const [entries, setEntries] = useState<TrashedMemorySystem[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [purgeTarget, setPurgeTarget] = useState<TrashedMemorySystem | null>(null);
  const [purging, setPurging] = useState(false);

  const refresh = async () => {
    setLoading(true);
    setError(null);
    try {
      const wsList = await gw.request("workspace.list", {});
      if (!wsList.ok) throw new Error(wsList.error?.message ?? "workspace.list failed");
      const list = wsList.payload as Array<{ localPath: string }>;
      const paths = list.map((w) => w.localPath).filter(Boolean);
      const res = await listTrashedMemorySystems(gw, paths);
      setEntries(res);
    } catch (e) {
      setError(e?.message ?? "Failed to load trash");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void refresh(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function confirmPurge() {
    if (!purgeTarget) return;
    setPurging(true);
    try {
      await purgeTrashedMemorySystem(gw, purgeTarget.workspace_path, purgeTarget.dir_name);
      toast.success(`Deleted "${purgeTarget.slug}" permanently`, {
        description: purgeTarget.path,
      });
      setPurgeTarget(null);
      await refresh();
    } catch (e) {
      toast.error(e?.message ?? "Purge failed");
    } finally {
      setPurging(false);
    }
  }

  return (
    <PageShell>
      <div className="w-full">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-3">
            <Button variant="ghost" size="sm" onClick={onBack}>
              <ChevronLeft className="w-4 h-4 mr-1" /> Memories
            </Button>
            <h1 className="text-2xl font-semibold flex items-center gap-2">
              <Archive className="w-6 h-6 text-brand-icon" /> Trash
            </h1>
          </div>
          <Button variant="outline" size="sm" onClick={refresh} disabled={loading}>
            <RefreshCw className={cn("w-4 h-4 mr-2", loading && "animate-spin")} /> Refresh
          </Button>
        </div>
        <p className="text-sm text-muted-foreground mb-6">
          Memory systems whose files were moved to <code>.trash/</code> instead of being kept on disk. They&apos;re
          unregistered already — these are the leftover files, kept here in case you want to restore something
          before deleting for real. <span className="font-medium text-foreground">Permanent delete removes them
          for good — there&apos;s no undo.</span>
        </p>

        {loading && entries === null && (
          <Card className="p-8 flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="w-4 h-4 animate-spin" /> Loading trash…
          </Card>
        )}

        {error && (
          <Card className="p-6 border-destructive/40">
            <p className="text-sm text-destructive">{error}</p>
          </Card>
        )}

        {entries !== null && entries.length === 0 && !loading && (
          <Card className="p-8 border-dashed text-center">
            <p className="text-sm font-medium mb-1">Trash is empty</p>
            <p className="text-sm text-muted-foreground">
              When you remove a memory system with the &quot;Also delete the files&quot; option, the folder lands
              here before being purged.
            </p>
          </Card>
        )}

        {entries !== null && entries.length > 0 && (
          <Card className="overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[180px]">Slug</TableHead>
                  <TableHead className="w-[180px]">Trashed</TableHead>
                  <TableHead className="w-[90px] text-right">Files</TableHead>
                  <TableHead className="w-[100px] text-right">Size</TableHead>
                  <TableHead>Location</TableHead>
                  <TableHead className="w-[140px]" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {entries.map((e) => {
                  // Right-click mirrors the inline Delete button; both open
                  // the same rich purge-confirm Dialog.
                  const rowActions: RowAction[] = [
                    { key: "delete", label: "Delete", icon: Trash2, destructive: true, onSelect: () => setPurgeTarget(e) },
                  ];
                  return (
                  <RowActionsContextMenu key={e.path} items={rowActions}>
                  <TableRow>
                    <TableCell className="font-medium align-middle">{e.slug}</TableCell>
                    <TableCell className="text-xs text-muted-foreground align-middle">
                      {e.trashed_at ? formatTrashedAt(e.trashed_at) : "unknown"}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground align-middle text-right">
                      {e.file_count.toLocaleString()}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground align-middle text-right">
                      {formatBytes(e.size_bytes)}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground align-middle">
                      <code className="break-all">{e.path}</code>
                    </TableCell>
                    <TableCell className="align-middle text-right">
                      <Button
                        variant="destructive"
                        size="sm"
                        onClick={() => setPurgeTarget(e)}
                      >
                        <Trash2 className="w-3.5 h-3.5 mr-1.5" /> Delete
                      </Button>
                    </TableCell>
                  </TableRow>
                  </RowActionsContextMenu>
                  );
                })}
              </TableBody>
            </Table>
          </Card>
        )}

        <Dialog open={!!purgeTarget} onOpenChange={(o) => { if (!purging && !o) setPurgeTarget(null); }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Permanently delete &quot;{purgeTarget?.slug}&quot;?</DialogTitle>
              <DialogDescription>
                This removes the folder from disk for good. There is no recycle bin step after this — the files
                are gone.
              </DialogDescription>
            </DialogHeader>
            {purgeTarget && (
              <Notice tone="danger" accent>
                <NoticeTitle>About to delete</NoticeTitle>
                <NoticeText className="break-all">
                  <code>{purgeTarget.path}</code>
                </NoticeText>
                <NoticeText>
                  {purgeTarget.file_count.toLocaleString()} file(s), {formatBytes(purgeTarget.size_bytes)}.
                  {purgeTarget.trashed_at && (
                    <> Originally trashed {formatTrashedAt(purgeTarget.trashed_at)}.</>
                  )}
                </NoticeText>
              </Notice>
            )}
            <DialogFooter>
              <Button variant="ghost" disabled={purging} onClick={() => setPurgeTarget(null)}>
                Cancel
              </Button>
              <Button variant="destructive" disabled={purging} onClick={confirmPurge}>
                {purging ? (
                  <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Deleting…</>
                ) : (
                  <><Trash2 className="w-4 h-4 mr-2" /> Delete permanently</>
                )}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </PageShell>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatTrashedAt(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

// ---------------------------------------------------------------------------
// Per-memory Search tab — runs the same `context_search` the agents use,
// scoped to this memory system's Fold project (when attached). Useful for
// testing the bank: "what would an agent see if it searched for X here?".
//
// If the memory has no Fold project attached, the search is best-effort:
// it still runs the global FTS5 + skills pipeline but the operator is told
// the results aren't scoped to this memory's contents on disk yet.
// ---------------------------------------------------------------------------

function AttachFoldProjectPanel({ slug }: { slug: string }) {
  const gw = useContext(GatewayContext);
  const api = useFoldApi();
  const [projects, setProjects] = useState<FoldProject[] | null>(null);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await api.listProjects();
        if (cancelled) return;
        setProjects(res.projects);
      } catch (e) {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : "Search projects could not be loaded.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [api]);

  async function attach() {
    if (!selectedSlug) return;
    const project = projects?.find((p) => p.slug === selectedSlug);
    if (!project) return;
    setSaving(true);
    try {
      await setMemorySystemFoldProject(gw, slug, {
        fold_project: project.slug,
        fold_project_id: project.id,
        // endpoint URL + token var get enriched server-side from context_sources
        fold_endpoint_url: null,
        fold_token_var: null,
      });
      toast.success("Search connected", {
        description: `${project.name} will now keep this Memory Space searchable.`,
      });
      // The memory_systems.updated event will refresh the detail row.
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Search could not be connected.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="mt-3 space-y-4 rounded-xl border-border p-5 shadow-sm">
      <div>
        <p className="mb-2 text-base font-semibold">Connect search</p>
        <p className="text-sm text-muted-foreground leading-relaxed">
          Choose the search index that should keep this Memory Space available to recall.
        </p>
      </div>

      {loading && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="w-4 h-4 animate-spin" /> Loading search projects…
        </div>
      )}

      {error && (
        <p className="text-sm text-destructive">{error}</p>
      )}

      {!loading && projects !== null && projects.length === 0 && (
        <div className="text-sm text-muted-foreground">
          No search indexes are available yet.
        </div>
      )}

      {!loading && projects !== null && projects.length > 0 && (
        <div className="flex items-center gap-2">
          <Select value={selectedSlug ?? undefined} onValueChange={(v) => setSelectedSlug(v)}>
            <SelectTrigger className="flex-1">
              <SelectValue placeholder="Choose a search project…" />
            </SelectTrigger>
            <SelectContent>
              {projects.map((p) => (
                <SelectItem key={p.id} value={p.slug}>
                  <div className="flex flex-col items-start">
                    <span className="font-medium">{p.name}</span>
                    {p.memory_count > 0 ? (
                      <span className="text-xs text-muted-foreground">
                        {p.memory_count.toLocaleString()} memories
                      </span>
                    ) : null}
                  </div>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button onClick={attach} disabled={saving || !selectedSlug}>
            {saving ? (
              <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Attaching…</>
            ) : (
              <>Connect search</>
            )}
          </Button>
        </div>
      )}
    </Card>
  );
}

function MemorySemanticSearch({ detail }: { detail: MemorySystemDetail }) {
  const gw = useContext(GatewayContext);
  const api = useJobsApi();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [hits, setHits] = useState<ContextSearchHit[]>([]);
  const [indexedRoot, setIndexedRoot] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function runSearch(q: string) {
    const trimmed = q.trim();
    if (!trimmed) return;
    setSubmitted(trimmed);
    setLoading(true);
    setError(null);
    setResult(null);
    setHits([]);
    try {
      const res = await memorySystemsContextSearch(gw, {
        query: trimmed,
        slug: detail.slug,
      });
      setResult(res.text);
      setHits(res.hits);
      setIndexedRoot(res.indexedRoot);
    } catch (e) {
      setError(e?.message ?? "Search failed");
    } finally {
      setLoading(false);
    }
  }

  // Open a hit's file in its host workspace at the hit's line range. Hit
  // file_paths are relative to the memory system's indexed root; resolve the
  // registered workspace containing that root the same way FilesTab does,
  // then deep-link via /workspaces/:id?file=&line= (handled by WorkspaceFiles).
  async function openHit(hit: ContextSearchHit, start?: number, end?: number) {
    if (!hit.file_path || !indexedRoot) return;
    try {
      const workspaces = await api.listNamedWorkspaces();
      const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
      const root = norm(indexedRoot);
      const ws = workspaces.find(
        (w) => w.localPath && root.toLowerCase().startsWith(norm(w.localPath).toLowerCase()),
      );
      if (!ws) {
        toast.error("No registered workspace contains this memory system's files.");
        return;
      }
      const rel = root.slice(norm(ws.localPath).length).replace(/^\/+/, "");
      const filePath = rel ? `${rel}/${hit.file_path}` : hit.file_path;
      const lineQ =
        start != null ? `&line=${start}${end != null && end !== start ? `-${end}` : ""}` : "";
      navigate(`/workspaces/${ws.id}?file=${encodeURIComponent(filePath)}${lineQ}`);
    } catch (e) {
      toast.error(e?.message ?? "Failed to open file.");
    }
  }

  return (
    <Card className="space-y-4 rounded-xl border-border p-5 shadow-sm">
      <div>
        <h3 className="font-semibold">Search this memory</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Find ideas and details across the content indexed for this Memory Space.
        </p>
      </div>

      <div className="flex items-center gap-2">
        <div className="relative flex-1 min-w-[240px]">
          <SearchIcon className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-brand-icon" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void runSearch(query);
            }}
            placeholder="Search this memory…"
            className="w-full h-10 rounded-full border border-border bg-card pl-11 pr-10 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:border-brand-icon focus:ring-2 focus:ring-brand-icon/20"
            disabled={loading}
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear search"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 flex items-center justify-center w-6 h-6 rounded-full text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
        <Button onClick={() => void runSearch(query)} disabled={loading || query.trim().length === 0} className="shrink-0">
          {loading ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <SearchIcon className="w-4 h-4 mr-2" />}
          Search
        </Button>
      </div>

      {submitted && !loading && !error && result && (
        <div className="border-t pt-4 space-y-4">
          <div className="text-xs text-muted-foreground">
            Query: <code className="text-foreground/70">{submitted}</code>
          </div>

          {/* Structured hits — clickable when the file can be resolved into a
              registered workspace; each opens at the hit's line range. */}
          {hits.filter((h) => h.file_path).length > 0 && (
            <div className="divide-y divide-[hsl(var(--divider))] border-y border-[hsl(var(--divider))]">
              {hits
                .filter((h) => h.file_path)
                .map((h, i) => {
                  const canOpen = !!indexedRoot;
                  const sections = (h.sections ?? []).filter((s) => /^:\d+/.test(s.range));
                  return (
                    <div
                      key={`${h.path}-${i}`}
                      className="px-3 py-2 hover:bg-[color-mix(in_srgb,hsl(var(--button-hover))_50%,hsl(var(--card)))] transition-colors"
                    >
                      <button
                        type="button"
                        disabled={!canOpen}
                        onClick={() => void openHit(h, h.line_start, h.line_end)}
                        title={canOpen ? `Open ${h.file_path}${h.line_start != null ? ` at L${h.line_start}` : ""}` : undefined}
                        className={cn("block w-full text-left", canOpen && "cursor-pointer")}
                      >
                        <div className="flex items-center gap-2 text-xs">
                          <FileText className="h-3 w-3 text-brand-icon shrink-0" />
                          <span className="font-mono truncate">{h.file_path}</span>
                          {h.line_start != null && (
                            <span className="text-muted-foreground shrink-0">
                              L{h.line_start}
                              {h.line_end != null && h.line_end !== h.line_start ? `–${h.line_end}` : ""}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">{h.snippet}</p>
                      </button>
                      {sections.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1 mt-1">
                          <span className="text-[10px] text-muted-foreground/60">also in this file:</span>
                          {sections.map((s) => {
                            const m = /^:(\d+)(?:-(\d+))?$/.exec(s.range);
                            const sStart = m ? Number(m[1]) : undefined;
                            const sEnd = m?.[2] != null ? Number(m[2]) : undefined;
                            return (
                              <button
                                key={s.range}
                                type="button"
                                disabled={!canOpen || sStart == null}
                                onClick={() => void openHit(h, sStart, sEnd)}
                                title={s.snippet || undefined}
                                className={cn(
                                  "font-mono text-[10px] px-1 py-0.5 rounded bg-muted text-muted-foreground",
                                  canOpen && "hover:text-foreground cursor-pointer",
                                )}
                              >
                                L{s.range.slice(1)}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
            </div>
          )}

          <div className="prose prose-sm max-w-none dark:prose-invert prose-headings:font-semibold prose-pre:bg-muted prose-pre:text-foreground prose-code:before:content-none prose-code:after:content-none">
            <ReactMarkdown components={OUTSIDE_LINK_COMPONENTS}>{result}</ReactMarkdown>
          </div>
        </div>
      )}

      {loading && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground pt-2">
          <Loader2 className="w-4 h-4 animate-spin" /> Searching…
        </div>
      )}

      {error && (
        <div className="text-sm text-destructive pt-2">{error}</div>
      )}

      {!submitted && !loading && (
        <p className="text-xs text-muted-foreground italic">
          Try a topic, idea or detail you remember saving.
        </p>
      )}
    </Card>
  );
}

export function MemoryFoldTab({ detail }: { detail: MemorySystemDetail }) {
  const api = useFoldApi();
  const { status: gatewayStatus } = useGatewayStatus();
  const [status, setStatus] = useState<MemorySystemFoldStatus | null>(null);
  // Fold's own server reading, read only while the binding looks dead: a Fold
  // that doesn't answer is filed as dead_binding too, and this tells them apart.
  const [server, setServer] = useState<FoldStatus | null>(null);
  const [usage, setUsage] = useState<FoldRuntimeUsage | null>(null);
  const [range, setRange] = useState<FoldRuntimeRange>("24h");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<
    "pause" | "resume" | "index" | "full" | "repair" | null
  >(null);
  const [pauseOpen, setPauseOpen] = useState(false);
  const [fullReindexOpen, setFullReindexOpen] = useState(false);
  const [announcement, setAnnouncement] = useState("");

  // Polls, a finished action and a new slug can overlap, and Fold's health
  // check can take up to 30 s: only the latest load may write what it read.
  const loadSeqRef = useRef(0);
  const loadStatus = useCallback(async () => {
    if (gatewayStatus !== "connected") return;
    const seq = ++loadSeqRef.current;
    try {
      const next = await api.getMemoryStatus(detail.slug);
      if (loadSeqRef.current !== seq) return;
      setStatus(next);
      setError(null);
      const nextServer = next.health === "dead_binding" ? await api.getStatus().catch(() => null) : null;
      if (loadSeqRef.current !== seq) return;
      setServer(nextServer);
    } catch {
      if (loadSeqRef.current !== seq) return;
      // No fresh reading: drop the last server reading with it, so no hint
      // outlives the read it came from.
      setServer(null);
      setError("Could not refresh the search index.");
    } finally {
      if (loadSeqRef.current === seq) setLoading(false);
    }
  }, [api, detail.slug, gatewayStatus]);

  // A different Space: nothing read for the last one applies, and its loads in flight are dropped.
  useEffect(() => {
    loadSeqRef.current += 1;
    setServer(null);
  }, [detail.slug]);

  const loadUsage = useCallback(async () => {
    if (gatewayStatus !== "connected") return;
    try {
      setUsage(await api.getMemoryUsage(detail.slug, range));
    } catch {
      setUsage(null);
    }
  }, [api, detail.slug, gatewayStatus, range]);

  useEffect(() => {
    void Promise.all([loadStatus(), loadUsage()]);
  }, [loadStatus, loadUsage]);

  const runtimeHealth = memoryRuntimeHealth(status);
  const pollingFast =
    action !== null ||
    runtimeHealth?.status === "indexing" ||
    runtimeHealth?.status === "indexing_pausing";
  useVisiblePolling(
    loadStatus,
    gatewayStatus === "connected",
    pollingFast ? 4_000 : 30_000,
  );

  const paused = foldHealthIsPaused(runtimeHealth);
  const pausing =
    runtimeHealth?.status === "indexing_pausing" ||
    runtimeHealth?.pause?.phase === "pausing";
  const foldDown = foldTabServerNotAnswering(status, server);
  const binding = foldBindingPresentation(status, server);
  const unbound =
    status?.health === "unbound" ||
    (!detail.fold_project && !detail.fold_project_id && status?.configured !== true);
  const needsRepair =
    !foldDown &&
    (status?.health === "half_binding" ||
      status?.health === "stale_root" ||
      status?.health === "dead_binding" ||
      status?.health === "endpoint_mismatch");
  const waitingForAiAccount =
    !foldDown && !needsRepair && !paused && foldTabWaitingForAiAccount(status);
  const waitingControlReason = waitingForAiAccount ? FOLD_WAITING_FOR_AI_ACCOUNT_REASON : undefined;
  const memoryCount = runtimeHealth?.memory_count ?? status?.memory_count;
  const sourceFiles = runtimeHealth?.source_files ?? status?.source_files;
  const filesSkipped = runtimeHealth?.files_skipped ?? status?.files_skipped ?? null;
  const skippedReasons = runtimeHealth?.skipped_by_reason ?? status?.skipped_by_reason ?? null;
  const lastIndexed = runtimeHealth?.last_indexed ?? status?.last_indexed;
  const currentJobUsage = runtimeHealth?.indexing?.token_usage;
  const projectId = status?.fold_project_id ?? runtimeHealth?.project_id ?? null;

  const finishAction = async (message: string) => {
    setAnnouncement(message);
    await Promise.all([loadStatus(), loadUsage()]);
  };

  const pause = async (until: string | null) => {
    setAction("pause");
    try {
      await api.pauseMemory(detail.slug, until);
      setPauseOpen(false);
      toast.success("Indexing is pausing", {
        description: "Fold will stop at the next safe point.",
      });
      await finishAction("Indexing is pausing.");
    } catch {
      toast.error("Could not pause indexing");
    } finally {
      setAction(null);
    }
  };

  const resume = async () => {
    setAction("resume");
    try {
      await api.resumeMemory(detail.slug);
      toast.success("Indexing resumed", {
        description: "Queued changes can now continue.",
      });
      await finishAction("Indexing resumed.");
    } catch {
      toast.error("Could not resume indexing");
    } finally {
      setAction(null);
    }
  };

  const reindex = async (force: boolean) => {
    setAction(force ? "full" : "index");
    try {
      const result = await api.reindexMemory(detail.slug, force, force);
      const queuedAfterResume = paused
        ? " It will start after indexing resumes."
        : "";
      const joinedExisting = result.deduplicated
        ? result.effective_force === false && force
          ? " An existing update was already queued, so a full re-index was not added."
          : " This work was already queued."
        : "";
      const message = `${result.message || (force ? "Full re-index queued." : "Indexing queued.")}${joinedExisting}${queuedAfterResume}`;
      toast.success(force ? "Full re-index requested" : "Index changes requested", {
        description: message,
      });
      setFullReindexOpen(false);
      await finishAction(message);
    } catch {
      toast.error(force ? "Could not start a full re-index" : "Could not index changes");
    } finally {
      setAction(null);
    }
  };

  const repair = async () => {
    setAction("repair");
    try {
      const result = await api.repairMemoryBinding(detail.slug);
      if (result.status) setStatus(result.status);
      toast.success("Search connection repaired", {
        description:
          result.indexing.status === "reindex_queued"
            ? "Indexing has been queued."
            : result.indexing.status === "indexing"
              ? "Indexing is running."
              : "The connection is ready.",
      });
      await finishAction("Search connection repaired.");
    } catch {
      toast.error("Could not repair the search connection");
    } finally {
      setAction(null);
    }
  };

  if (loading && !status) {
    return (
      <div className="flex min-h-40 items-center justify-center text-sm text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
        Checking Fold…
      </div>
    );
  }

  if (!status) {
    return (
      <Card className="mt-3 space-y-3 rounded-xl border-destructive/30 p-5">
        <p className="text-sm text-destructive">
          {error ?? "The search index could not be checked."}
        </p>
        <Button type="button" variant="outline" onClick={() => void loadStatus()}>
          Try again
        </Button>
      </Card>
    );
  }

  if (unbound) {
    return <AttachFoldProjectPanel slug={detail.slug} />;
  }

  return (
    <div className="mt-3 space-y-4" data-assist-surface="Memory Space Fold">
      <div className="sr-only" aria-live="polite">
        {announcement}
      </div>
      {error ? (
        <Card className="border-destructive/30 p-4 text-sm text-destructive">{error}</Card>
      ) : null}

      <Card className="space-y-4 rounded-xl p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-semibold">Status and controls</h3>
              <FoldStatusBadge
                status={runtimeHealth?.status ?? (needsRepair ? "indexing_error" : "ready")}
                presentation={foldDown || waitingForAiAccount ? binding : undefined}
              />
              {status?.shared_with_workspace ? (
                <Badge variant="outline">Shared index</Badge>
              ) : null}
            </div>
            {binding.description ? (
              <p className="mt-1 text-sm text-muted-foreground">{binding.description}</p>
            ) : null}
            {foldTabNotAnsweringHintShows(status, server) ? <FoldNotAnsweringHint className="mt-1" /> : null}
            {waitingForAiAccount || projectId ? (
              <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1">
                {waitingForAiAccount ? (
                  <Link
                    to="/admin/accounts"
                    className="inline-flex text-xs font-medium text-primary hover:underline"
                  >
                    Connect an account
                  </Link>
                ) : null}
                {projectId ? (
                  <Link
                    to={`/admin/fold?project=${encodeURIComponent(projectId)}`}
                    className="inline-flex text-xs font-medium text-primary hover:underline"
                  >
                    View on Fold overview
                  </Link>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2">
            {foldDown ? null : needsRepair ? (
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={action !== null || pausing}
                onClick={() => void repair()}
              >
                {action === "repair" ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <RefreshCw className="h-4 w-4" aria-hidden="true" />
                )}
                Repair connection
              </Button>
            ) : paused ? (
              <FoldResumeButton busy={action === "resume"} onClick={() => void resume()} />
            ) : (
              <span className="inline-flex" title={waitingControlReason}>
                <Button
                  type="button"
                  variant="outline"
                  className={cn("min-h-11", waitingForAiAccount && "bg-muted text-muted-foreground")}
                  disabled={action !== null || waitingForAiAccount}
                  title={waitingControlReason}
                  onClick={() => setPauseOpen(true)}
                >
                  <Pause className="h-4 w-4" aria-hidden="true" />
                  {pausing ? "Pausing…" : "Pause indexing"}
                </Button>
              </span>
            )}
            <span className="inline-flex" title={waitingControlReason}>
              <Button
                type="button"
                variant="outline"
                className={cn("min-h-11", waitingForAiAccount && "bg-muted text-muted-foreground")}
                disabled={action !== null || needsRepair || foldDown || waitingForAiAccount}
                title={waitingControlReason}
                onClick={() => void reindex(false)}
              >
                {action === "index" ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <RefreshCw className="h-4 w-4" aria-hidden="true" />
                )}
                Index changes
              </Button>
            </span>
            <span className="inline-flex" title={waitingControlReason}>
              <Button
                type="button"
                variant="outline"
                className={cn("min-h-11", waitingForAiAccount && "bg-muted text-muted-foreground")}
                disabled={action !== null || needsRepair || foldDown || waitingForAiAccount}
                title={waitingControlReason}
                onClick={() => setFullReindexOpen(true)}
              >
                Full re-index
              </Button>
            </span>
          </div>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span>Last indexed {formatFoldDate(lastIndexed)}</span>
          {currentJobUsage ? (
            <span>
              This indexing run{" "}
              <strong className="font-semibold tabular-nums text-foreground">
                {formatFoldTokens(currentJobUsage.total_tokens)} tokens
              </strong>
            </span>
          ) : null}
        </div>
        {runtimeHealth ? <FoldIndexProgress health={runtimeHealth} /> : null}
        {paused ? (
          <>
            <FoldPausedNote
              until={runtimeHealth?.pause?.until}
              fullReindexWaiting={runtimeHealth?.pause?.deferred_work?.full_reindex}
            />
            <p className="text-xs text-muted-foreground">
              Searches and other on-demand Fold work can still use tokens while background indexing
              is paused.
            </p>
          </>
        ) : null}
      </Card>

      <FoldUnindexedStrip
        block={status?.unindexed}
        projectName={detail.title?.trim() || detail.slug}
        runtimeId={status?.runtime_id ?? runtimeHealth?.runtime_id ?? null}
        onRetried={() => void loadStatus()}
      />

      <Card className="rounded-xl p-5">
        <h3 className="font-semibold">What&apos;s indexed</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          The memory content in this Space is indexed. Its setup and access files are not.
        </p>
        <div className="mt-4 flex flex-wrap gap-3 text-sm">
          <span className="rounded-lg bg-muted px-3 py-2">
            <strong>{memoryCount?.toLocaleString() ?? "Unknown"}</strong> memories indexed
          </span>
          <span className="rounded-lg bg-muted px-3 py-2">
            <strong>{sourceFiles?.toLocaleString() ?? "Unknown"}</strong> files included
          </span>
          {filesSkipped ? (
            <span
              className="rounded-lg bg-muted px-3 py-2"
              title={describeFoldSkipReasons(skippedReasons)}
            >
              <strong>{filesSkipped.toLocaleString()}</strong> files skipped
            </span>
          ) : null}
        </div>
        {status?.shared_with_workspace ? (
          <p className="mt-3 text-xs text-muted-foreground">
            These totals belong to a shared index, not only this Memory Space.
          </p>
        ) : null}
      </Card>

      {!needsRepair && !foldDown ? <MemorySemanticSearch detail={detail} /> : null}

      <Card className="space-y-4 rounded-xl p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h3 className="font-semibold">Token usage</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              Actual usage recorded for this search index.
            </p>
          </div>
          <div className="w-full space-y-1.5 sm:w-40">
            <Label htmlFor="memory-fold-usage-range">Time range</Label>
            <Select value={range} onValueChange={(value) => setRange(value as FoldRuntimeRange)}>
              <SelectTrigger id="memory-fold-usage-range" className="min-h-11">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="24h">24 hours</SelectItem>
                <SelectItem value="7d">7 days</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
        <FoldUsageSummary usage={usage} />
        {status?.shared_with_workspace ? (
          <p className="text-xs text-muted-foreground">
            This usage belongs to the shared index.
          </p>
        ) : null}
      </Card>

      <PauseIndexingDialog
        open={pauseOpen}
        onOpenChange={setPauseOpen}
        busy={action === "pause"}
        onConfirm={pause}
      />
      <FullReindexDialog
        open={fullReindexOpen}
        onOpenChange={setFullReindexOpen}
        memoryCount={memoryCount}
        fileCount={sourceFiles}
        busy={action === "full"}
        onConfirm={() => reindex(true)}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Fold binding health pill (detail header)
//
// The registry row alone can't distinguish a live binding from a corpse, so
// this fetches memory_systems.fold_status (live fold check) and renders a
// health chip + a Repair/Attach button backed by memory_systems.attach_fold
// (verify-and-heal + index verify).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// System location — "workspace name / relative dir" instead of the raw host
// path. Full paths are operator TMI on the page; error branches that need the
// exact path for manual recovery keep it.
// ---------------------------------------------------------------------------

/** UTF-8 string -> base64, chunked so large contract files can't blow the btoa arg limit. */
function textToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** The memory system's directory relative to its workspace root (e.g. "fold"). */
function systemRelativeDir(detail: MemorySystemDetail): string {
  const norm = (p: string) => (p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  const wsPath = norm(detail.workspace_path);
  const sysRoot = norm(detail.system_root);
  if (wsPath && sysRoot.toLowerCase().startsWith(wsPath.toLowerCase())) {
    return sysRoot.slice(wsPath.length).replace(/^\/+/, "") || "/";
  }
  return sysRoot.split("/").pop() ?? sysRoot;
}

function SystemLocationPill({ detail }: { detail: MemorySystemDetail }) {
  const api = useJobsApi();
  const [wsName, setWsName] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const workspaces = await api.listNamedWorkspaces();
        const norm = (p: string) => (p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
        const ws = workspaces.find((w) => norm(w.localPath) === norm(detail.workspace_path));
        if (!cancelled) setWsName(ws?.name ?? null);
      } catch {
        if (!cancelled) setWsName(null);
      }
    })();
    return () => { cancelled = true; };
  }, [api, detail.workspace_path]);

  const relDir = systemRelativeDir(detail);
  return (
    <span className="inline-flex items-start gap-1.5 px-2.5 py-1 rounded-full bg-muted max-w-full">
      <span className="font-semibold text-foreground/80 shrink-0">Location:</span>
      <span className="text-foreground/80 break-all min-w-0">
        {wsName ? <>{wsName} / <code>{relDir}</code></> : <code>{relDir}</code>}
      </span>
    </span>
  );
}

export function FoldBindingPill({ detail }: { detail: MemorySystemDetail }) {
  const api = useFoldApi();
  const [renderedSlug, setRenderedSlug] = useState(detail.slug);
  const [status, setStatus] = useState<MemorySystemFoldStatus | null>(null);
  const [server, setServer] = useState<FoldStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [repairing, setRepairing] = useState(false);

  if (renderedSlug !== detail.slug) {
    setRenderedSlug(detail.slug);
    setStatus(null);
    setServer(null);
    setLoading(true);
  }

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setServer(null);
    api.getMemoryStatus(detail.slug)
      .then(async (s) => {
        if (cancelled) return;
        setStatus(s);
        const nextServer = s.health === "dead_binding" ? await api.getStatus().catch(() => null) : null;
        if (!cancelled) setServer(nextServer);
      })
      .catch(() => {
        if (!cancelled) {
          setStatus(null);
          setServer(null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [api, detail.slug, detail.updated_at]);

  async function repair() {
    setRepairing(true);
    try {
      const res = await api.repairMemoryBinding(detail.slug);
      const idx = res.indexing;
      if (idx.status === "verify_failed" || idx.status === "error") {
        toast.error("The connection was repaired, but indexing could not be checked.");
      } else if (idx.status === "verified") {
        toast.success("Search connection repaired", { description: `${idx.memory_count?.toLocaleString() ?? "?"} memories indexed.` });
      } else {
        toast.success("Search connection repaired", {
          description:
            idx.status === "reindex_queued"
              ? "Indexing has been queued."
              : idx.status === "indexing"
                ? "Indexing is running."
                : undefined,
        });
      }
      if (res.status) {
        setStatus(res.status);
        setServer(null);
      }
    } catch (e) {
      toast.error((e as Error)?.message ?? "The search connection could not be repaired.");
    } finally {
      setRepairing(false);
    }
  }

  if (loading && !status) {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-muted text-muted-foreground">
        <Loader2 className="w-3 h-3 animate-spin" /> Fold…
      </span>
    );
  }
  if (!status) {
    return (
      <Link
        to={`/manage/memories/${encodeURIComponent(detail.slug)}/fold`}
        className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-muted-foreground hover:text-foreground"
      >
        Fold · Unavailable
      </Link>
    );
  }

  const foldDown = foldTabServerNotAnswering(status, server);
  const presentation = foldBindingPresentation(status, server);
  const runtime = memoryRuntimeHealth(status);
  const count = runtime?.memory_count ?? status.memory_count;
  const projectId = status.fold_project_id ?? runtime?.project_id ?? null;
  const repairable =
    !foldDown &&
    (status.health === "half_binding" ||
      status.health === "stale_root" ||
      status.health === "dead_binding" ||
      status.health === "endpoint_mismatch");
  const unbound = status.health === "unbound" || (!detail.fold_project && !detail.fold_project_id);

  return (
    <span className="inline-flex items-center gap-1.5 max-w-full">
      <Link
        to={
          projectId
            ? `/admin/fold?project=${encodeURIComponent(projectId)}`
            : `/manage/memories/${encodeURIComponent(detail.slug)}/fold`
        }
        className="inline-flex max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-2xl bg-muted px-2.5 py-1 text-muted-foreground transition-colors hover:text-foreground"
      >
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current [corner-shape:round]" aria-hidden="true" />
        <span className="whitespace-nowrap font-semibold text-foreground/80">Fold</span>
        <span className="whitespace-nowrap">· {presentation.label}</span>
        {count != null ? <span className="whitespace-nowrap">· {count.toLocaleString()} memories</span> : null}
      </Link>
      {unbound ? (
        <Button asChild size="sm" variant="outline" className="h-7 shrink-0 px-2 text-xs">
          <Link to={`/manage/memories/${encodeURIComponent(detail.slug)}/fold`}>Connect search</Link>
        </Button>
      ) : repairable ? (
        <Button
          size="sm"
          variant="outline"
          className="h-7 px-2 text-xs shrink-0"
          onClick={() => void repair()}
          disabled={repairing}
        >
          {repairing ? <Loader2 className="w-3 h-3 mr-1 animate-spin" /> : <RefreshCw className="w-3 h-3 mr-1" />}
          Repair connection
        </Button>
      ) : null}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Detail view
// ---------------------------------------------------------------------------

function MemoryDetail({
  slug,
  activeTab,
  onTabChange,
  onBack,
}: {
  slug: string;
  activeTab: MemoryDetailTab;
  onTabChange: (tab: MemoryDetailTab) => void;
  onBack: () => void;
}) {
  const gw = useContext(GatewayContext);
  const [detail, setDetail] = useState<MemorySystemDetail | null>(null);
  const [settings, setSettings] = useState<MemorySystemSettings | null>(null);
  const [inboxCount, setInboxCount] = useState<number>(0);
  const [detailSleepRunning, setDetailSleepRunning] = useState<boolean>(false);
  const [detailSleepSessionKey, setDetailSleepSessionKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // Registry timestamps drive full detail refreshes. The monitor's separate
  // running fields keep sleep progress live without another detail RPC.
  const { data: memorySystemsState } = useMemorySystemsMonitor();
  const monitoredSystem = memorySystemsState?.systems.find((system) => system.slug === slug);
  const lastUpdated = monitoredSystem?.updated_at;
  const monitorHasSleepState =
    memorySystemsState?.runningSlugs !== undefined ||
    memorySystemsState?.runningSlug !== undefined;
  const sleepRunning = monitorHasSleepState
    ? monitoredSystem?.sleep_running ??
      (memorySystemsState.runningSlugs ??
        (memorySystemsState.runningSlug ? [memorySystemsState.runningSlug] : [])).includes(slug)
    : detailSleepRunning;
  const sleepSessionKey = sleepRunning
    ? monitoredSystem?.sleep_session_key ??
      (memorySystemsState?.runningSlug === slug
        ? memorySystemsState.runningSessionKey
        : detailSleepSessionKey)
    : null;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    getMemorySystem(gw, slug).then(
      (resp) => {
        if (cancelled) return;
        setDetail(resp.system);
        setSettings(resp.settings);
        setInboxCount(resp.inbox_count);
        setDetailSleepRunning(resp.sleep_running);
        setDetailSleepSessionKey(resp.sleep_session_key ?? null);
        setError(null);
        setLoading(false);
      },
      (e) => { if (!cancelled) { setError(e?.message ?? "Failed to load"); setLoading(false); } },
    );
    return () => { cancelled = true; };
  }, [gw, slug, lastUpdated]);

  // A file in the Space's Files tab opens as a tab beside the page (private-repo/1p/plans/panels/ ruling 35).
  return (
    <PageWithTabs scope={`memory:${slug}`}>
    <PageShell>
      <div className="w-full">
        <button
          onClick={onBack}
          className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-4 transition-colors"
        >
          <ChevronLeft className="w-4 h-4" /> Back to all memories
        </button>

        {loading && !detail && (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
          </div>
        )}

        {error && (
          <Notice tone="danger" accent>
            <NoticeText>{error}</NoticeText>
          </Notice>
        )}

        {detail && (
          <MemoryDetailContent
            detail={detail}
            settings={settings}
            inboxCount={inboxCount}
            sleepRunning={sleepRunning}
            sleepSessionKey={sleepSessionKey}
            activeTab={activeTab}
            onTabChange={onTabChange}
            onDeleted={onBack}
          />
        )}
      </div>
    </PageShell>
    </PageWithTabs>
  );
}

/**
 * The Remove dialog for one Memory Space. Its own component because it owns
 * three answers, not one: unregister, whether the files go to the workspace's
 * trash, and -- since the operator ruling of 2026-09-04 -- whether the Space's
 * Fold search index goes with it. The index used to be dropped silently: the
 * registry row went and the project stayed on the Fold server with nothing
 * able to reach it. Both extra boxes start unticked, and the gateway refuses a
 * delete that leaves the Fold question unanswered, so the answer is always the
 * operator's.
 */
export function RemoveSpaceDialog({
  detail,
  open,
  onOpenChange,
  onDeleted,
}: {
  detail: MemorySystemDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDeleted: () => void;
}) {
  const gw = useContext(GatewayContext);
  const foldApi = useFoldApi();
  const [removeFiles, setRemoveFiles] = useState(false);
  const [removeFold, setRemoveFold] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [foldMemoryCount, setFoldMemoryCount] = useState<number | null>(null);
  const bound = Boolean(detail.fold_project);
  // Through a ref, so the effect below depends on what should reopen the
  // question -- a different Space, a fresh open -- and NOT on the api object's
  // identity. An effect that clears the operator's ticks must not be able to
  // run on an unrelated re-render.
  const foldApiRef = useRef(foldApi);
  foldApiRef.current = foldApi;

  // Fresh answers every time it opens: a dialog that remembered last time's
  // ticks would delete an index on a second Remove nobody meant that way.
  useEffect(() => {
    setRemoveFiles(false);
    setRemoveFold(false);
    setFoldMemoryCount(null);
    if (!open || !bound) return;
    let cancelled = false;
    (async () => {
      try {
        const status = await foldApiRef.current.getMemoryStatus(detail.slug);
        if (!cancelled) setFoldMemoryCount(status.memory_count ?? null);
      } catch {
        // The size is a courtesy; the question stands without it.
        if (!cancelled) setFoldMemoryCount(null);
      }
    })();
    return () => { cancelled = true; };
  }, [open, bound, detail.slug]);

  async function confirmRemove() {
    setRemoving(true);
    try {
      const result = await deleteMemorySystem(gw, detail.slug, {
        trash: removeFiles,
        deleteFoldProject: removeFold,
      });
      const foldNote = result.fold_project_deleted ? " Its search index was deleted too." : "";
      if (result.trashed_to) {
        toast.success(`"${detail.slug}" unregistered.`, {
          description: `Files moved to ${result.trashed_to}. Recoverable until .trash/ is purged.${foldNote}`,
        });
      } else {
        toast.success(`"${detail.slug}" unregistered.`, {
          description: `Files left in place (${systemRelativeDir(detail)} under the workspace). You can re-register later.${foldNote}`,
        });
      }
      onOpenChange(false);
      onDeleted();
    } catch (e) {
      toast.error((e as Error)?.message ?? "Delete failed");
    } finally {
      setRemoving(false);
    }
  }

  const confirmLabel =
    removeFiles && removeFold
      ? "Unregister, trash files and delete index"
      : removeFiles
        ? "Unregister and trash files"
        : removeFold
          ? "Unregister and delete index"
          : "Unregister";

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!removing) onOpenChange(o); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Remove &quot;{detail.slug}&quot;?</DialogTitle>
          <DialogDescription>
            Unregistering drops this memory system from the registry. Agents will stop seeing it in
            <code className="mx-1 text-foreground/70">context_search</code>and
            <code className="mx-1 text-foreground/70">save_memory</code>routing. You can re-register it later
            if the files are still on disk.
          </DialogDescription>
        </DialogHeader>

        <div className="mt-1 divide-y divide-[hsl(var(--divider))] border-y border-[hsl(var(--divider))]">
          <label className="flex items-start gap-3 py-3 cursor-pointer">
            <Checkbox
              checked={removeFiles}
              onCheckedChange={(v) => setRemoveFiles(v === true)}
              className="mt-0.5"
            />
            <div className="text-sm">
              <div className="font-medium">Also delete the files</div>
              <div className="text-muted-foreground text-xs mt-0.5">
                Move <code className="text-foreground/70">{systemRelativeDir(detail)}</code> into
                <code className="mx-1 text-foreground/70">.trash/memory-systems/</code>under the workspace.
                Recoverable until the trash is purged manually — not a permanent delete.
              </div>
            </div>
          </label>
          {bound && (
            <label className="flex items-start gap-3 py-3 cursor-pointer">
              <Checkbox
                checked={removeFold}
                onCheckedChange={(v) => setRemoveFold(v === true)}
                className="mt-0.5"
              />
              <div className="text-sm">
                <div className="font-medium">
                  Also delete its Fold project
                  {foldMemoryCount != null && ` (${foldMemoryCount.toLocaleString()} memories)`}?
                </div>
                <div className="text-muted-foreground text-xs mt-0.5">
                  This cannot be undone even if the Space is restored from Trash. Leave it unticked and
                  the index stays on the Fold server with nothing pointing at it.
                </div>
              </div>
            </label>
          )}
        </div>

        {removeFiles && (
          <Notice tone="danger" accent>
            <NoticeTitle>Heads up</NoticeTitle>
            <NoticeText>
              All inbox entries, concept files, events, and contract files (README, READ, WRITE, access.json)
              under this memory system will move to the workspace&apos;s <code>.trash/</code> folder. Anything an
              agent saved here that hasn&apos;t been consolidated yet goes with it.
            </NoticeText>
          </Notice>
        )}

        <DialogFooter>
          <Button variant="ghost" disabled={removing} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant={removeFiles || removeFold ? "destructive" : "default"}
            disabled={removing}
            onClick={confirmRemove}
          >
            {removing ? (
              <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Removing…</>
            ) : (
              <><Trash2 className="w-4 h-4 mr-2" /> {confirmLabel}</>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function MemoryDetailContent({
  detail,
  settings,
  inboxCount,
  sleepRunning,
  sleepSessionKey,
  activeTab,
  onTabChange,
  onDeleted,
}: {
  detail: MemorySystemDetail;
  settings: MemorySystemSettings | null;
  inboxCount: number;
  sleepRunning: boolean;
  sleepSessionKey: string | null;
  activeTab: MemoryDetailTab;
  onTabChange: (tab: MemoryDetailTab) => void;
  onDeleted: () => void;
}) {
  const { enabled: projectsEnabled } = useProject();
  const api = useJobsApi();
  useAssistDefinitions(
    MEMORY_DETAIL_ASSIST_DEFS,
    `memory-space-${activeTab}`,
    "tab",
  );
  const [removeOpen, setRemoveOpen] = useState(false);

  // Contract files (README/READ/WRITE.md) save through the workspace file API,
  // so the Edit buttons need the registered workspace backing this system.
  const [contractWsId, setContractWsId] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const workspaces = await api.listNamedWorkspaces();
        const norm = (p: string) => (p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
        const ws = workspaces.find((w) => norm(w.localPath) === norm(detail.workspace_path));
        if (!cancelled) setContractWsId(ws?.id ?? null);
      } catch {
        if (!cancelled) setContractWsId(null);
      }
    })();
    return () => { cancelled = true; };
  }, [api, detail.workspace_path]);

  // undefined (no matching workspace) hides the Edit button instead of
  // offering a save that cannot land.
  const contractSaver = (fileName: string) => {
    if (!contractWsId) return undefined;
    const relDir = systemRelativeDir(detail);
    const path = relDir && relDir !== "/" ? `${relDir}/${fileName}` : fileName;
    return async (text: string) => {
      await api.uploadNamedWorkspaceFile(contractWsId, path, textToBase64(text), true);
    };
  };
  return (
    <div data-assist-surface={`Memory Space > ${MEMORY_DETAIL_TAB_LABELS[activeTab]}`}>
      <Card className="rounded-2xl border-border shadow-sm p-5 mb-5">
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 sm:gap-4">
          <div className="flex items-start gap-3 sm:gap-4 min-w-0 flex-1">
            <div className="w-10 h-10 rounded-lg bg-sidebar-accent flex items-center justify-center shrink-0">
              <Brain className="w-5 h-5 text-brand-icon" strokeWidth={2} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                {/* The README's first heading is the title: the rename rewrites it on disk, and the detail
                    refetches on the updated event. The same rename as a connected memory's card. */}
                <SpaceTitleEditor
                  space={detail.slug}
                  title={detail.title ?? detail.slug}
                  clearsTo={detail.slug}
                  inputClassName="text-base font-semibold"
                  heading={<h1 className="text-xl font-semibold leading-tight break-words min-w-0">{detail.title ?? detail.slug}</h1>}
                />
                <AudienceBadge audience={detail.audience} />
                {detail.is_legacy_engram && (
                  <Badge variant="outline" className="text-xs">legacy engram layout</Badge>
                )}
              </div>
              {detail.title && detail.title !== detail.slug && (
                <code className="text-xs text-muted-foreground">{detail.slug}</code>
              )}
              {(detail.summary || detail.purpose) && (
                <p className="text-sm text-muted-foreground mt-1.5 leading-relaxed">{detail.summary ?? detail.purpose}</p>
              )}
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 mt-3 text-xs">
                <SystemLocationPill detail={detail} />
                <FoldBindingPill detail={detail} />
                <CopySpaceStatus slug={detail.slug} />
                {detail.categories.length > 0 && (
                  <span className="inline-flex items-start gap-1.5 px-2.5 py-1 rounded-full bg-muted max-w-full">
                    <span className="font-semibold text-foreground/80 shrink-0">Categories:</span>
                    <span className="text-muted-foreground break-words min-w-0">{detail.categories.join(", ")}</span>
                  </span>
                )}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2 self-start">
            <CopySpaceAction slug={detail.slug} name={detail.title ?? detail.slug} />
            <Button variant="destructive" size="sm" onClick={() => setRemoveOpen(true)} className="shrink-0 [@media(pointer:coarse)]:min-h-11">
              <Trash2 className="w-4 h-4 mr-2" /> Remove
            </Button>
          </div>
        </div>
      </Card>

      <RemoveSpaceDialog
        detail={detail}
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        onDeleted={onDeleted}
      />

      <Tabs
        value={activeTab}
        onValueChange={(value) => onTabChange(value as MemoryDetailTab)}
      >
        <TabsList className="max-w-full justify-start overflow-x-auto">
          <TabsTrigger value="readme"><FileText className="w-3.5 h-3.5 mr-1.5" />Readme</TabsTrigger>
          <TabsTrigger value="read"><Eye className="w-3.5 h-3.5 mr-1.5" />Read</TabsTrigger>
          <TabsTrigger value="write"><FileText className="w-3.5 h-3.5 mr-1.5" />Write</TabsTrigger>
          <TabsTrigger value="files"><FolderOpen className="w-3.5 h-3.5 mr-1.5" />Files</TabsTrigger>
          <TabsTrigger value="fold"><Brain className="w-3.5 h-3.5 mr-1.5" />Fold</TabsTrigger>
          <TabsTrigger value="access"><Lock className="w-3.5 h-3.5 mr-1.5" />Access</TabsTrigger>
          <TabsTrigger value="sleep"><RefreshCw className="w-3.5 h-3.5 mr-1.5" />Sleep</TabsTrigger>
          {projectsEnabled ? <TabsTrigger value="projects"><FolderOpen className="w-3.5 h-3.5 mr-1.5" />Projects</TabsTrigger> : null}
        </TabsList>
        <TabsContent value="readme">
          <MarkdownCard label="Readme" lastEdit={detail.updated_at} text={detail.readme_md} placeholder="README.md missing" onSave={contractSaver("README.md")} />
        </TabsContent>
        <TabsContent value="read">
          <MarkdownCard label="Read" lastEdit={detail.updated_at} text={detail.read_md} placeholder="READ.md missing" onSave={contractSaver("READ.md")} />
        </TabsContent>
        <TabsContent value="write">
          <MarkdownCard label="Write" lastEdit={detail.updated_at} text={detail.write_md} placeholder="WRITE.md missing" onSave={contractSaver("WRITE.md")} />
        </TabsContent>
        <TabsContent value="files">
          <FilesTab detail={detail} />
        </TabsContent>
        <TabsContent value="fold">
          <MemoryFoldTab detail={detail} />
        </TabsContent>
        <TabsContent value="access">
          <MemoryAccessPanel
            slug={detail.slug}
            initial={detail.access_json}
            audience={detail.audience}
            spaceKind={detail.space_kind}
            ownerAgentId={detail.owner_agent_id}
          />
        </TabsContent>
        <TabsContent value="sleep">
          <SleepEditor
            slug={detail.slug}
            settings={settings}
            inboxCount={inboxCount}
            sleepRunning={sleepRunning}
            sleepSessionKey={sleepSessionKey}
            lastSleepAt={detail.last_sleep_at}
            sleepFaultAt={detail.sleep_fault_at ?? null}
            sleepFaultReason={detail.sleep_fault_reason ?? null}
          />
        </TabsContent>
        {projectsEnabled ? (
          <TabsContent value="projects">
            <EntityProjectsTab
              entityType="memory"
              entityId={detail.memory_id}
              entityLabel="this memory"
              ownerAgentId={detail.owner_agent_id}
            />
          </TabsContent>
        ) : null}
      </Tabs>
    </div>
  );
}

export function SleepEditor({
  slug,
  settings,
  inboxCount,
  sleepRunning,
  sleepSessionKey,
  lastSleepAt,
  sleepFaultAt,
  sleepFaultReason,
}: {
  slug: string;
  settings: MemorySystemSettings | null;
  inboxCount: number;
  sleepRunning: boolean;
  sleepSessionKey: string | null;
  lastSleepAt: string | null;
  sleepFaultAt: string | null;
  sleepFaultReason: string | null;
}) {
  const gw = useContext(GatewayContext);
  const [thresholdFiles, setThresholdFiles] = useState(settings?.sleep.threshold_files ?? 15);
  const [thresholdHours, setThresholdHours] = useState(
    Math.max(60, settings?.sleep.threshold_minutes ?? 48 * 60) / 60,
  );
  const [enabled, setEnabled] = useState(settings?.sleep.enabled ?? true);
  const [saving, setSaving] = useState(false);
  const [triggering, setTriggering] = useState(false);
  const sleepSessionPath = sleepSessionKey
    ? `/chat/${sleepSessionKey.split(":").map(encodeURIComponent).join("/")}`
    : null;

  // Reset when row updates (e.g. operator-edited settings.json on disk)
  useEffect(() => {
    if (!settings) return;
    setThresholdFiles(settings.sleep.threshold_files);
    setThresholdHours(Math.max(60, settings.sleep.threshold_minutes) / 60);
    setEnabled(settings.sleep.enabled);
  }, [settings]);

  const isDirty =
    settings != null &&
    (thresholdFiles !== settings.sleep.threshold_files ||
      Math.round(thresholdHours * 60) !== Math.max(60, settings.sleep.threshold_minutes) ||
      enabled !== settings.sleep.enabled);

  async function save() {
    if (!settings) return;
    setSaving(true);
    try {
      await setMemorySystemSettings(gw, slug, {
        ...settings,
        sleep: {
          threshold_files: thresholdFiles,
          threshold_minutes: Math.round(thresholdHours * 60),
          enabled,
        },
      });
      toast.success("Settings saved");
    } catch (e) {
      toast.error(e?.message ?? "Save failed");
    } finally {
      setSaving(false);
    }
  }

  async function runNow() {
    setTriggering(true);
    try {
      const result = (await triggerSleep(gw, slug)) as { status?: string; message?: string };
      if (result?.status === "queued") {
        toast.success(`Sleep queued for "${slug}"`);
      } else if (result?.status === "launching" || result?.status === "running") {
        toast.success(`Sleep started on "${slug}"`);
      } else if (result?.status === "completed") {
        toast.success(`Sleep run finished on "${slug}"`);
      } else if (result?.status === "spawned") {
        toast.success(`Sleep started on "${slug}"`);
      } else if (result?.status === "skipped") {
        toast.info(`Sleep skipped: ${result?.message ?? "another system is sleeping"}`);
      } else {
        toast.error(`Sleep ${result?.status ?? "failed"}: ${result?.message ?? "unknown"}`);
      }
    } catch (e) {
      toast.error(e?.message ?? "Sleep trigger failed");
    } finally {
      setTriggering(false);
    }
  }

  return (
    <Card className="rounded-2xl border-border shadow-sm p-6 mt-3">
      <blockquote className="border-l-4 border-primary pl-4 mb-5 flex flex-col items-start gap-2 text-sm text-foreground/80">
        <p>
          Sleep tidies this memory. It reads new entries from the inbox and files them into the right places.
        </p>
        {/* Its own line rather than an inline link: the shared button is a pill,
            and a pill dropped mid-sentence breaks the line it sits on. */}
        <AssistExplainButton
          prompt={`Explain how sleep works for the ${slug} Memory Space, including when it runs and what its safety controls mean.`}
          title="Help with this Memory Space's sleep"
          className="assist-shine inline-flex h-8 items-center gap-1.5 rounded-full border border-primary/30 bg-background px-3 text-xs font-medium text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          How sleep works
        </AssistExplainButton>
      </blockquote>

      {sleepRunning && (
        <div className={cn(noticeClassName({ tone: "info", accent: true }, false), "flex flex-col gap-3 px-[14px] py-3 mb-5 sm:flex-row sm:items-center")}>
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-[hsl(var(--notice-icon))] motion-reduce:animate-none" />
            <div className="min-w-0">
              <NoticeTitle>Sleeping…</NoticeTitle>
              <NoticeText>Reading the inbox, preserving useful detail and organising the Memory Space through Engram.</NoticeText>
            </div>
          </div>
          {sleepSessionPath ? (
            <Button asChild variant="outline" size="sm" className="shrink-0 self-start bg-background/80 sm:self-center">
              <Link to={sleepSessionPath}>
                <MessageCircle className="mr-2 h-3.5 w-3.5" />
                View sleep session
              </Link>
            </Button>
          ) : null}
        </div>
      )}

      {sleepFaultAt ? (
        <Notice tone="warning" accent className="mb-5">
          <AlertTriangle aria-hidden="true" />
          <NoticeTitle>Automatic sleep needs attention</NoticeTitle>
          <NoticeText>{sleepFaultReason ?? "The last run could not safely finish."}</NoticeText>
          <NoticeText>Fix the problem, then queue another pass when the global safety controls allow it. A later verified run clears this warning.</NoticeText>
        </Notice>
      ) : null}

      <div className="grid grid-cols-3 gap-4 mb-5 text-sm">
        <div>
          <div className="text-xs text-muted-foreground mb-1">Pending in inbox</div>
          <div className="text-lg font-semibold">{inboxCount}</div>
        </div>
        <div>
          <div className="text-xs text-muted-foreground mb-1">Last sleep</div>
          <div className="text-lg font-semibold">{lastSleepAt ? formatDate(lastSleepAt) : "never"}</div>
        </div>
        <div>
          <div className="text-xs text-muted-foreground mb-1">Status</div>
          <div className="text-lg font-semibold">{sleepRunning ? "running" : sleepFaultAt ? "needs attention" : enabled ? "scheduled" : "disabled"}</div>
        </div>
      </div>

      <div className="border-t pt-5">
        <div className="flex items-center justify-between mb-4">
          <div>
            <Label htmlFor={`sleep-enabled-${slug}`} className="text-sm font-medium">Sleep enabled</Label>
            <p className="text-xs text-muted-foreground mt-0.5">Off disables sleep entirely for this memory system.</p>
          </div>
          <Switch id={`sleep-enabled-${slug}`} checked={enabled} onCheckedChange={setEnabled} />
        </div>

        <div className="grid grid-cols-2 gap-4 mb-4">
          <div>
            <Label htmlFor={`threshold-files-${slug}`} className="text-xs text-muted-foreground">When inbox has at least</Label>
            <div className="flex items-center gap-2 mt-1">
              <Input
                id={`threshold-files-${slug}`}
                type="number"
                min={1}
                value={thresholdFiles}
                onChange={(e) => setThresholdFiles(Math.max(1, parseInt(e.target.value, 10) || 1))}
                disabled={!enabled}
                className="w-24"
              />
              <span className="text-sm text-muted-foreground">files</span>
            </div>
          </div>
          <div>
            <Label htmlFor={`threshold-hours-${slug}`} className="text-xs text-muted-foreground">…or every</Label>
            <div className="flex items-center gap-2 mt-1">
              <Input
                id={`threshold-hours-${slug}`}
                type="number"
                min={1}
                step={0.25}
                value={thresholdHours}
                onChange={(e) => setThresholdHours(Math.max(1, parseFloat(e.target.value) || 1))}
                disabled={!enabled}
                className="w-24"
              />
              <span className="text-sm text-muted-foreground">hours</span>
            </div>
          </div>
        </div>

        <p className="text-xs text-muted-foreground mb-5">
          Whichever fires first makes this Memory Space eligible. Starts for the same Memory Space remain at least one hour apart. The coordinator starts up to its configured limit and queues extra runs.
        </p>

        <div className="flex items-center justify-between pt-4 border-t">
          <Button variant="outline" onClick={runNow} disabled={triggering || sleepRunning}>
            {triggering ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <RefreshCw className="w-4 h-4 mr-2" />}
            Sleep now
          </Button>
          <Button onClick={save} disabled={!isDirty || saving}>
            {saving ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
            Save settings
          </Button>
        </div>
      </div>
    </Card>
  );
}

function MarkdownCard({
  label,
  lastEdit,
  text,
  placeholder,
  onSave,
}: {
  label: string;
  lastEdit?: string | null;
  text: string | null;
  placeholder: string;
  /** Persist an edited copy. Omitted = read-only (no Edit button). */
  onSave?: (text: string) => Promise<void>;
}) {
  const formattedEdit = lastEdit ? formatDate(lastEdit) : null;
  // Local copy so a save renders immediately: contract writes go through the
  // workspace file API, which doesn't emit the memory-systems update event
  // that would refresh `detail`. Prop changes reset it at render time.
  const [current, setCurrent] = useState(text);
  const [lastProp, setLastProp] = useState(text);
  if (text !== lastProp) {
    setLastProp(text);
    setCurrent(text);
  }
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);

  if (!current) {
    return (
      <Card className="rounded-2xl border-dashed border-border p-6 mt-3 bg-card/40">
        <p className="text-sm text-muted-foreground italic">{placeholder}</p>
      </Card>
    );
  }
  const copyText = () => {
    void navigator.clipboard.writeText(current).then(
      () => toast.success(`${label} copied`),
      () => toast.error("Copy failed"),
    );
  };
  const save = async () => {
    if (!onSave) return;
    setSaving(true);
    try {
      await onSave(draft);
      setCurrent(draft);
      setEditing(false);
      toast.success(`${label} saved`);
    } catch (e) {
      toast.error(e?.message ?? "Save failed");
    } finally {
      setSaving(false);
    }
  };
  return (
    <Card className="rounded-2xl border-border shadow-sm p-6 mt-3">
      <div className="flex items-start justify-between gap-3 mb-4">
        <div>
          <div className="inline-flex items-center gap-2 text-sm font-semibold text-[hsl(var(--tone-success-fg))]">
            <span className="w-2 h-2 rounded-full bg-emerald-500" />
            {label}
          </div>
          {formattedEdit && (
            <div className="text-xs text-muted-foreground mt-0.5">Last edit {formattedEdit}</div>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {editing ? (
            <>
              <Button size="sm" onClick={() => void save()} disabled={saving}>
                {saving ? <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> : <Check className="w-3.5 h-3.5 mr-1.5" />} Save
              </Button>
              <Button size="sm" variant="outline" onClick={() => setEditing(false)} disabled={saving}>
                <X className="w-3.5 h-3.5 mr-1.5" /> Cancel
              </Button>
            </>
          ) : (
            <>
              {onSave && (
                <Button size="sm" variant="outline" onClick={() => { setDraft(current); setEditing(true); }}>
                  <Pencil className="w-3.5 h-3.5 mr-1.5" /> Edit
                </Button>
              )}
              <Button size="sm" variant="outline" onClick={copyText}>
                <Copy className="w-3.5 h-3.5 mr-1.5" /> Copy
              </Button>
            </>
          )}
        </div>
      </div>
      {editing ? (
        <Textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          disabled={saving}
          spellCheck={false}
          className="min-h-[360px] font-mono text-sm leading-relaxed"
        />
      ) : (
        <div className="prose prose-sm max-w-none dark:prose-invert prose-headings:font-semibold prose-pre:bg-muted prose-pre:text-foreground prose-code:before:content-none prose-code:after:content-none">
          <ReactMarkdown components={OUTSIDE_LINK_COMPONENTS}>{current}</ReactMarkdown>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Files tab — read-only-ish workspace explorer scoped to the memory system root.
//
// Resolves the host workspace from the memory system's workspace_path and
// derives the initial path (system_root relative to workspace localPath) so
// the explorer opens directly inside the memory system's folder, not at the
// workspace root.
// ---------------------------------------------------------------------------

export function FilesTab({ detail }: { detail: MemorySystemDetail }) {
  const api = useJobsApi();
  const {
    enabled: projectsEnabled,
    ready: projectScopeReady,
    scopeProjectId,
    lastProjectId,
  } = useProject();
  const projectScopeKey = projectScopeReady ? scopeProjectId ?? "all-projects" : "pending";
  // Remotes filter on project ACCESS: a missing id drops every
  // connection-backed remote instead of widening, so with Projects disabled
  // name the project they were created under rather than sending nothing.
  const remoteScopeProjectId = projectsEnabled ? scopeProjectId : lastProjectId;
  const explorerRef = useRef<WorkspaceExplorerHandle>(null);
  const [resolved, setResolved] = useState<{
    workspaceId: string;
    workspaceName: string;
    initialPath: string;
    mounts: NamedWorkspaceDetail["mounts"];
    remotes: WorkspaceRemote[];
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadedScopeKey, setLoadedScopeKey] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!projectScopeReady) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const [workspaces, remotes] = await Promise.all([
          api.listNamedWorkspaces(),
          api.listRemotes(undefined, remoteScopeProjectId),
        ]);
        const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
        const wsPath = norm(detail.workspace_path);
        const sysRoot = norm(detail.system_root);
        const ws = workspaces.find((w) => norm(w.localPath) === wsPath);
        if (!ws) {
          if (!cancelled) {
            setResolved(null);
            setError(
              `No registered workspace matches ${detail.workspace_path}. The memory system points to a workspace that isn't in this runtime's workspace list.`,
            );
            setLoadedScopeKey(projectScopeKey);
            setLoading(false);
          }
          return;
        }
        // Initial path = system_root minus workspace localPath.
        let initialPath = "";
        if (sysRoot.toLowerCase().startsWith(wsPath.toLowerCase())) {
          initialPath = sysRoot.slice(wsPath.length).replace(/^\/+/, "");
        }
        const detailFull = await api.getNamedWorkspace(ws.id);
        if (cancelled) return;
        setResolved({
          workspaceId: ws.id,
          workspaceName: ws.name,
          initialPath,
          mounts: detailFull.mounts,
          remotes,
        });
        setLoadedScopeKey(projectScopeKey);
        setLoading(false);
      } catch (e) {
        if (cancelled) return;
        setResolved(null);
        setError(e?.message ?? "Failed to load workspace.");
        setLoadedScopeKey(projectScopeKey);
        setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [api, detail.workspace_path, detail.system_root, projectScopeKey, projectScopeReady, remoteScopeProjectId]);

  if (!projectScopeReady || loadedScopeKey !== projectScopeKey || loading) {
    return (
      <Card className="rounded-2xl border-border shadow-sm p-6 mt-3 flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="w-4 h-4 animate-spin" /> Loading files…
      </Card>
    );
  }
  if (error) {
    return (
      <Card className="rounded-2xl border-destructive/40 shadow-sm p-6 mt-3">
        <p className="text-sm text-destructive">{error}</p>
        <p className="text-xs text-muted-foreground mt-2">
          The memory system root is <code>{detail.system_root}</code>. You can still browse it from your file
          manager directly.
        </p>
      </Card>
    );
  }
  if (!resolved) return null;
  return (
    // The explorer draws its own list box, so nothing is drawn round it: one container.
    <div className="mt-3">
      <div className="flex items-center justify-between gap-3 px-1 pb-2">
        <p className="text-xs text-muted-foreground min-w-0 truncate">
          Browsing the <span className="font-medium text-foreground">{resolved.workspaceName}</span> workspace —
          changes here affect the memory system directly.
        </p>
        <div className="flex items-center gap-2 shrink-0">
          <Button type="button" size="sm" variant="outline" onClick={() => explorerRef.current?.triggerUpload()}>
            <Upload className="h-4 w-4" />
            Upload
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => explorerRef.current?.triggerCreateFolder()}>
            <Plus className="h-4 w-4" />
            New Folder
          </Button>
        </div>
      </div>
      <WorkspaceExplorer
        ref={explorerRef}
        namedWorkspaceId={resolved.workspaceId}
        mounts={resolved.mounts}
        remotes={resolved.remotes}
        mode="full"
        hideToolbar
        initialPath={resolved.initialPath}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Access summary — first-class Global Memory plus preserved legacy ACL rows
// ---------------------------------------------------------------------------

export function MemoryAccessPanel({
  slug,
  initial,
  audience,
  spaceKind = "shared",
  ownerAgentId = null,
}: {
  slug: string;
  initial: AccessJson;
  audience: "internal" | "public";
  spaceKind?: "agent" | "shared";
  ownerAgentId?: string | null;
}) {
  const gw = useContext(GatewayContext);
  const isPrimary = spaceKind === "agent";
  const [savedGlobal, setSavedGlobal] = useState<GlobalMemoryAccess | null>(null);
  const [globalDraft, setGlobalDraft] = useState<GlobalMemoryAccess | null>(null);
  const [loadingGlobal, setLoadingGlobal] = useState(true);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [reloadGlobal, setReloadGlobal] = useState(0);
  const [confirmGlobalWrite, setConfirmGlobalWrite] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (isPrimary) {
      setSavedGlobal(null);
      setGlobalDraft(null);
      setGlobalError(null);
      setLoadingGlobal(false);
      setConfirmGlobalWrite(false);
      return;
    }
    let cancelled = false;
    setLoadingGlobal(true);
    setGlobalError(null);
    setConfirmGlobalWrite(false);
    void getGlobalMemoryAccess(gw, slug)
      .then((access) => {
        if (cancelled) return;
        setSavedGlobal(access);
        setGlobalDraft(access);
      })
      .catch((error) => {
        if (cancelled) return;
        setGlobalError(
          error instanceof Error
            ? error.message
            : "Global Memory could not be loaded.",
        );
      })
      .finally(() => {
        if (!cancelled) setLoadingGlobal(false);
      });
    return () => {
      cancelled = true;
    };
  }, [gw, isPrimary, reloadGlobal, slug]);

  const isDirty =
    savedGlobal !== null &&
    globalDraft !== null &&
    (savedGlobal.enabled !== globalDraft.enabled ||
      savedGlobal.linkPolicy !== globalDraft.linkPolicy);

  async function save() {
    if (!globalDraft) return;
    setSaving(true);
    try {
      const updated = await setGlobalMemoryAccess(
        gw,
        slug,
        globalDraft,
        globalDraft.enabled &&
          globalDraft.linkPolicy === "manage" &&
          confirmGlobalWrite,
      );
      setSavedGlobal(updated);
      setGlobalDraft(updated);
      setConfirmGlobalWrite(false);
      toast.success("Global Memory access updated.");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Global Memory update failed.");
    } finally {
      setSaving(false);
    }
  }

  const legacyRows = useMemo(
    () =>
      Object.entries(initial.agents).sort(([left], [right]) =>
        left === "*" ? -1 : right === "*" ? 1 : left.localeCompare(right),
      ),
    [initial.agents],
  );
  const writeNeedsConfirmation =
    globalDraft?.enabled === true && globalDraft.linkPolicy === "manage";

  return (
    <Card className="mt-3 space-y-6 rounded-2xl border-border p-4 shadow-sm sm:p-6">
      {isPrimary ? (
        <section className="space-y-3" aria-labelledby={`primary-memory-${slug}`}>
          <div className="flex flex-wrap items-center gap-2">
            <h3 id={`primary-memory-${slug}`} className="text-base font-semibold">
              Primary Memory
            </h3>
            <Badge variant="secondary">Follows its agent</Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            This Memory Space belongs to {ownerAgentId ? (
              <code className="text-foreground/80">{ownerAgentId}</code>
            ) : (
              "its owner"
            )}. It stays private to that agent and follows it between projects.
          </p>
          <p className="text-xs text-muted-foreground">
            Manage the agent&apos;s project membership to change where this Memory is available.
          </p>
        </section>
      ) : (
      <section className="space-y-4" aria-labelledby={`global-memory-${slug}`}>
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 id={`global-memory-${slug}`} className="text-base font-semibold">
              Global Memory
            </h3>
            <Badge variant="secondary">All agents</Badge>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Make this Memory Space available to every current and future agent,
            regardless of project. Global agents always receive read and search
            together.
          </p>
        </div>

        {loadingGlobal ? (
          <div className="flex min-h-24 items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading Global Memory access…
          </div>
        ) : globalError ? (
          <Notice tone="danger" accent>
            <NoticeText>{globalError}</NoticeText>
            <div>
              <Button
                type="button"
                variant="outline"
                className="mt-3 min-h-11"
                onClick={() => setReloadGlobal((current) => current + 1)}
              >
                Try again
              </Button>
            </div>
          </Notice>
        ) : globalDraft ? (
          <div className="space-y-4">
            <div
              className={cn(
                "flex min-h-14 items-center justify-between gap-4 border-y border-[hsl(var(--divider))] py-2",
                // Switched off, the save button's own line comes next: one line, not two.
                !globalDraft.enabled && "border-b-transparent",
              )}
            >
              <Label htmlFor={`global-memory-enabled-${slug}`} className="flex min-h-11 cursor-pointer items-center text-sm font-medium">
                Available to all agents
              </Label>
              <Switch
                id={`global-memory-enabled-${slug}`}
                checked={globalDraft.enabled}
                onCheckedChange={(enabled) => {
                  setGlobalDraft((current) =>
                    current ? { ...current, enabled } : current,
                  );
                  setConfirmGlobalWrite(false);
                }}
              />
            </div>

            {globalDraft.enabled ? (
              <fieldset className="space-y-3">
                <legend className="text-sm font-semibold">
                  Should every agent be allowed to update it?
                </legend>
                <RadioGroup
                  value={globalDraft.linkPolicy}
                  onValueChange={(linkPolicy) => {
                    setGlobalDraft((current) =>
                      current
                        ? {
                            ...current,
                            linkPolicy: linkPolicy as GlobalMemoryAccess["linkPolicy"],
                          }
                        : current,
                    );
                    setConfirmGlobalWrite(false);
                  }}
                  className="gap-1"
                >
                  {/* Only the chosen row has an edge; the other keeps a clear one, so nothing moves when the choice does. */}
                  <Label
                    htmlFor={`global-memory-use-${slug}`}
                    className={cn(
                      "flex min-h-20 cursor-pointer items-start gap-3 rounded-lg border border-transparent p-4",
                      globalDraft.linkPolicy === "use" &&
                        "border-primary bg-primary/5",
                    )}
                  >
                    <RadioGroupItem
                      id={`global-memory-use-${slug}`}
                      value="use"
                      className="mt-0.5"
                    />
                    <span>
                      <span className="block text-sm font-semibold">
                        Read and search only
                      </span>
                      <span className="mt-1 block text-xs font-normal text-muted-foreground">
                        Every agent can use this knowledge, but only separately
                        authorised agents can update it.
                      </span>
                    </span>
                  </Label>
                  <Label
                    htmlFor={`global-memory-manage-${slug}`}
                    className={cn(
                      "flex min-h-20 cursor-pointer items-start gap-3 rounded-lg border border-transparent p-4",
                      globalDraft.linkPolicy === "manage" &&
                        "border-destructive bg-destructive/5",
                    )}
                  >
                    <RadioGroupItem
                      id={`global-memory-manage-${slug}`}
                      value="manage"
                      className="mt-0.5"
                    />
                    <span>
                      <span className="block text-sm font-semibold">
                        Read, search and update
                      </span>
                      <span className="mt-1 block text-xs font-normal text-muted-foreground">
                        Every agent can add or change memories, including agents
                        created later.
                      </span>
                    </span>
                  </Label>
                </RadioGroup>

                {writeNeedsConfirmation ? (
                  <Notice tone="danger" accent>
                    <NoticeTitle>
                      Global write access affects every agent
                    </NoticeTitle>
                    <NoticeText>
                      {audience === "public"
                        ? "This is a public Memory Space. Global writes can move untrusted content across the trust boundary."
                        : "Only use this for knowledge that every agent is trusted to change."}
                    </NoticeText>
                    <Label className="mt-3 flex min-h-11 cursor-pointer items-center gap-3 text-sm">
                      <Checkbox
                        checked={confirmGlobalWrite}
                        onCheckedChange={(checked) =>
                          setConfirmGlobalWrite(checked === true)
                        }
                      />
                      I understand that every agent can update this Memory Space.
                    </Label>
                  </Notice>
                ) : null}
              </fieldset>
            ) : null}

            <div className="flex justify-end border-t border-[hsl(var(--divider))] pt-4">
              <Button
                type="button"
                className="min-h-11"
                disabled={
                  !isDirty ||
                  saving ||
                  (writeNeedsConfirmation && !confirmGlobalWrite)
                }
                onClick={() => void save()}
              >
                {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                Save Global Memory
              </Button>
            </div>
          </div>
        ) : null}
      </section>
      )}

      <section className="space-y-4 border-t pt-6" aria-labelledby={`legacy-memory-access-${slug}`}>
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 id={`legacy-memory-access-${slug}`} className="text-base font-semibold">
              Legacy direct access
            </h3>
            <Badge variant="outline">Compatibility only</Badge>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Existing named and wildcard ACL rows are preserved for older
            integrations. They are shown for reference only. Add normal scope
            through Project Knowledge or Global Memory.
          </p>
        </div>

        {legacyRows.length > 0 ? (
          <div className="border-t border-[hsl(var(--divider))]">
            {legacyRows.map(([agent, entry]) => {
              const permissions = [
                ...(entry.r ? ["Read"] : []),
                ...(entry.w ? ["Write"] : []),
                ...(entry.s ? ["Legacy search"] : []),
              ];
              return (
                <div
                  key={agent}
                  className="flex min-h-14 flex-col gap-2 border-b border-[hsl(var(--divider))] py-3 sm:flex-row sm:items-center"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">
                      {agent === "*" ? "Wildcard fallback" : agent}
                    </span>
                    <span className="mt-0.5 block text-xs text-muted-foreground">
                      Preserved legacy rule
                    </span>
                  </span>
                  <span className="flex flex-wrap gap-1">
                    {(permissions.length > 0 ? permissions : ["No access"]).map(
                      (permission) => (
                        <Badge key={permission} variant="outline">
                          {permission}
                        </Badge>
                      ),
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="border-y border-[hsl(var(--divider))] py-5 text-sm text-muted-foreground">
            No legacy direct ACL rows are stored.
          </p>
        )}

        <p className="text-xs text-muted-foreground">
          Owners ({initial.owners.length}): {initial.owners.join(", ") || "None"}.
          Owner metadata is preserved and cannot be changed here.
        </p>
      </section>
    </Card>
  );
}
