import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { AlertTriangle, Brain, Check, ChevronLeft, Copy, Eye, FileText, FolderOpen, Loader2, Lock, MessageCircle, Pencil, Plus, RefreshCw, Trash2, Upload, X, Archive, Search as SearchIcon } from "lucide-react";
import ReactMarkdown from "react-markdown";
import PageShell from "@/components/PageShell";
import { useSession } from "@/contexts/SessionContext";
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
  type FoldProject,
  type NamedWorkspaceDetail,
  type WorkspaceRemote,
} from "@/gateway/jobsApi";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import WorkspaceExplorer, { type WorkspaceExplorerHandle } from "@/components/workspace/WorkspaceExplorer";
import { cn } from "@/lib/utils";
import { defineAssist } from "@/site-assist/schema";
import {
  useAssistDefinition,
  useAssistDefinitions,
} from "@/site-assist/SiteAssistContext";
import { AssistPromptButton } from "@/site-assist/AssistPrompt";
import { useMemorySystemList, useMemorySystemsMonitor } from "@/monitors/hooks";
import { useProject } from "@/contexts/ProjectContext";
import { useProjectLinks } from "@/hooks/useProjectLinks";
import { memorySystemMatchesProject } from "@/lib/memory-scope";
import { ProjectScopedEmptyState } from "@/components/ProjectScopedEmptyState";
import { EntityProjectsTab } from "@/components/projects/EntityProjectsTab";
import {
  deleteMemorySystem,
  getGlobalMemoryAccess,
  getMemorySystem,
  getMemorySystemFoldStatus,
  listTrashedMemorySystems,
  memorySystemsContextSearch,
  purgeTrashedMemorySystem,
  repairMemorySystemFoldBinding,
  scanMemorySystems,
  setMemorySystemFoldProject,
  setMemorySystemSettings,
  setMemorySystemTitle,
  setGlobalMemoryAccess,
  triggerSleep,
  type AccessJson,
  type GlobalMemoryAccess,
  type MemorySystemDetail,
  type MemorySystemFoldStatus,
  type MemorySystemRow,
  type MemorySystemSettings,
  type TrashedMemorySystem,
} from "@/monitors/memory-systems";

const CREATE_PROMPT = "I'd like to create a new memory system";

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
    "The Memories page lists agent-owned and shared Memory Spaces in the selected project, with audience filters, " +
    "search, creation, rescan and recoverable trash. Open a Space for its contracts, files, semantic search, " +
    "access, sleep settings and project connections. The page updates live as memories and Spaces change.",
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
  | "search"
  | "access"
  | "sleep"
  | "projects";

const MEMORY_DETAIL_TAB_LABELS: Record<MemoryDetailTab, string> = {
  readme: "Readme",
  read: "Read",
  write: "Write",
  files: "Files",
  search: "Search",
  access: "Access",
  sleep: "Sleep",
  projects: "Projects",
};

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
    title: "Memory Space: Read policy",
    coverage: {
      level: "partial",
      notes: "The assistant can explain the recall policy; editing the contract is done on the page.",
    },
    summary:
      "The Read tab shows the Space's recall contract: what agents should retrieve, what to prioritise and how " +
      "material from this Space should be used.",
    skills: ["ui-memories"],
    prompts: [
      {
        id: "review-read-policy",
        label: "Review the recall policy",
        prompt: "Review this Memory Space's read policy and suggest any useful corrections.",
      },
    ],
  }),
  defineAssist({
    id: "memory-space-write",
    title: "Memory Space: Write policy",
    coverage: {
      level: "partial",
      notes: "The assistant can follow and explain the filing policy; editing the contract is done on the page.",
    },
    summary:
      "The Write tab shows the Space's filing contract: what belongs here, where new notes or retained sources " +
      "land, and what must stay out.",
    skills: ["ui-memories"],
    prompts: [
      {
        id: "review-write-policy",
        label: "Review the filing policy",
        prompt: "Review this Memory Space's write policy and suggest any useful corrections.",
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
    id: "memory-space-search",
    title: "Memory Space: Search",
    coverage: { level: "full" },
    summary:
      "The Search tab runs the same semantic recall agents use, scoped to this Memory Space. Results can be " +
      "opened at their source file and line range.",
    skills: ["ui-memories"],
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
  const { resetChat } = useSession();
  const systems = useMemorySystemList();
  const { enabled: projectsEnabled, selectedProjectId } = useProject();
  const projectLinks = useProjectLinks("memory");
  const agentProjectLinks = useProjectLinks("agent");
  const projectSystems = useMemo(
    () => projectsEnabled
      ? systems.filter(
          (system) =>
            memorySystemMatchesProject(
              system,
              projectLinks,
              agentProjectLinks,
              selectedProjectId,
            ),
        )
      : systems,
    [agentProjectLinks, projectLinks, projectsEnabled, selectedProjectId, systems],
  );
  const { loading } = useMemorySystemsMonitor();
  // Selected system is driven by the URL (/manage/memories/:slug) so an agent
  // can deep-link an operator straight to their memory system.
  const { slug: routeSlug } = useParams<{ slug: string }>();
  const [trashOpen, setTrashOpen] = useState(false);
  const [rescanning, setRescanning] = useState(false);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<"all" | "internal" | "public">("all");

  // Hooks MUST run on every render — keep them above the early returns
  // below or React unmounts the tree and the page goes blank when the
  // operator drills into a memory.
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return projectSystems.filter((s) => {
      if (filter !== "all" && s.audience !== filter) return false;
      if (!q) return true;
      return (
        s.slug.toLowerCase().includes(q) ||
        (s.title ?? "").toLowerCase().includes(q) ||
        (s.summary ?? "").toLowerCase().includes(q) ||
        (s.purpose ?? "").toLowerCase().includes(q)
      );
    });
  }, [filter, projectSystems, search]);

  async function openCreateChat() {
    // Reset to a fresh main chat. Until the create-skill ships with a proper
    // composer-seed hook, copy the prompt to clipboard so the operator can
    // paste it. (When the create-skill lands, replace this with a direct
    // composer.send via route state.)
    try {
      await navigator.clipboard.writeText(CREATE_PROMPT);
      toast.success("Prompt copied — paste it to start", {
        description: CREATE_PROMPT,
      });
    } catch {
      toast.info("Type this to start", { description: CREATE_PROMPT });
    }
    resetChat();
    navigate("/");
  }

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

  if (routeSlug) {
    return <MemoryDetail slug={routeSlug} onBack={() => navigate("/manage/memories")} />;
  }

  if (trashOpen) {
    return <TrashView onBack={() => setTrashOpen(false)} />;
  }

  const totalCount = projectSystems.length;
  const internalCount = projectSystems.filter((s) => s.audience === "internal").length;
  const publicCount = projectSystems.filter((s) => s.audience === "public").length;

  return (
    <PageShell maxWidth="full">
      <div className="space-y-6">
        {/* Header: title + description on the left, stat tiles on the right (Figma layout). */}
        <div className="flex flex-col xl:flex-row xl:items-start xl:justify-between gap-6">
          <div className="flex items-start gap-3 min-w-0 xl:max-w-3xl">
            <div className="w-10 h-10 rounded-lg bg-sidebar-accent flex items-center justify-center shrink-0">
              <Brain className="w-5 h-5 text-brand-icon" strokeWidth={2} />
            </div>
            <div className="min-w-0">
              <h1 className="text-2xl font-semibold leading-tight">Memories</h1>
              <p className="text-sm text-muted-foreground mt-1">
                Storage spaces this instance can read from and write to. Each memory system has its own
                contract: who reads it, who writes, how content is filed.{" "}
                <span className="text-foreground font-medium">Internal</span> memories stay private to
                your instance; <span className="text-foreground font-medium">public</span> ones are
                surfaced to bots, customers, and the world.
              </p>
            </div>
          </div>
          <div className="grid grid-cols-3 gap-2 sm:gap-3 shrink-0 min-w-0">
            <StatTile label="TOTAL MEMORIES" value={totalCount} hint="across all audiences" />
            <StatTile label="INTERNAL" value={internalCount} hint="private to this instance" />
            <StatTile label="PUBLIC" value={publicCount} hint="visible to bots & customers" />
          </div>
        </div>

        {/* Search */}
        <div className="relative">
          <SearchIcon className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search memories"
            className="pl-10 h-11 rounded-full"
          />
        </div>

        {/* Filter pills + Trash / New — kept on a single line on mobile by
            tightening padding + button labels (icon-only Trash on mobile). */}
        <div className="flex items-center justify-between gap-2 sm:gap-3 flex-nowrap">
          <Tabs value={filter} onValueChange={(v) => setFilter(v as "all" | "internal" | "public")}>
            <TabsList className="h-8 sm:h-10 p-0.5 sm:p-1">
              <TabsTrigger value="all" className="px-2 sm:px-3 py-1 text-xs sm:text-sm">All</TabsTrigger>
              <TabsTrigger value="internal" className="px-2 sm:px-3 py-1 text-xs sm:text-sm">Internal</TabsTrigger>
              <TabsTrigger value="public" className="px-2 sm:px-3 py-1 text-xs sm:text-sm">Public</TabsTrigger>
            </TabsList>
          </Tabs>
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <Button variant="outline" size="sm" onClick={rescan} disabled={rescanning} className="px-2 sm:px-3 h-8 sm:h-9" title="Reconcile from disk">
              <RefreshCw className={cn("w-3.5 h-3.5 sm:w-4 sm:h-4 sm:mr-2", rescanning && "animate-spin")} />
              <span className="hidden sm:inline">Rescan</span>
            </Button>
            <Button variant="outline" size="sm" onClick={() => setTrashOpen(true)} className="px-2 sm:px-3 h-8 sm:h-9">
              <Archive className="w-3.5 h-3.5 sm:w-4 sm:h-4 sm:mr-2" />
              <span className="hidden sm:inline">Trash</span>
            </Button>
            <Button size="sm" onClick={openCreateChat} className="px-2 sm:px-3 h-8 sm:h-9">
              <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4 sm:mr-2" />
              <span className="text-xs sm:text-sm">New</span>
            </Button>
          </div>
        </div>

        {/* States */}
        {projectSystems.length === 0 && !loading && projectsEnabled && (
          <ProjectScopedEmptyState icon={Brain} noun="memories" />
        )}
        {projectSystems.length === 0 && !loading && !projectsEnabled && <EmptyState />}
        {projectSystems.length > 0 && filtered.length === 0 && (
          <div className="rounded-2xl border border-dashed border-border bg-card/40 px-6 py-10 text-center">
            <p className="text-sm font-medium">No memories match this filter</p>
            <p className="text-xs text-muted-foreground mt-1">Try a different tab or clear the search.</p>
          </div>
        )}

        {/* Card grid (Figma: 4 columns on xl, responsive down) */}
        {filtered.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
            {filtered.map((s) => (
              <MemoryCard key={s.slug} system={s} onClick={() => navigate(`/manage/memories/${s.slug}`)} />
            ))}
          </div>
        )}
      </div>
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

function MemoryCard({ system, onClick }: { system: MemorySystemRow; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="text-left rounded-2xl border border-border bg-card shadow-sm hover:border-primary/40 hover:shadow-md transition-all p-4 flex flex-col gap-3 h-full"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold text-sm truncate">{system.title ?? system.slug}</h3>
          {system.title && system.title !== system.slug && (
            <code className="block text-[10px] text-muted-foreground truncate">{system.slug}</code>
          )}
        </div>
        <AudienceBadge audience={system.audience} />
      </div>
      <p className="text-xs text-muted-foreground line-clamp-4 leading-relaxed flex-1">
        {system.summary ?? system.purpose ?? "No description"}
      </p>
      <div className="text-[11px] text-muted-foreground pt-2 border-t border-border/50">
        Updated {formatDate(system.updated_at)}
      </div>
    </button>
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
// across the gateway's workspaces. Per-row "Permanently delete" with a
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
    <PageShell maxWidth="full">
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
              <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-sm text-destructive">
                <div className="font-medium">About to delete</div>
                <div className="text-xs mt-1 text-destructive/90 break-all">
                  <code>{purgeTarget.path}</code>
                </div>
                <div className="text-xs mt-1 text-destructive/80">
                  {purgeTarget.file_count.toLocaleString()} file(s), {formatBytes(purgeTarget.size_bytes)}.
                  {purgeTarget.trashed_at && (
                    <> Originally trashed {formatTrashedAt(purgeTarget.trashed_at)}.</>
                  )}
                </div>
              </div>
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
  const api = useJobsApi();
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
        const res = await api.getFoldProjects();
        if (cancelled) return;
        setProjects(res.projects);
      } catch (e) {
        if (cancelled) return;
        setError(e?.message ?? "Failed to list Fold projects");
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
      toast.success(`Attached Fold project to "${slug}"`, {
        description: `Search will now run against ${project.name}.`,
      });
      // The memory_systems.updated event will refresh the detail row.
    } catch (e) {
      toast.error(e?.message ?? "Attach failed");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="rounded-2xl border-border shadow-sm p-6 mt-3 space-y-4">
      <div>
        <p className="text-base font-semibold mb-2">No Fold project attached</p>
        <p className="text-sm text-muted-foreground leading-relaxed">
          <span className="font-semibold text-foreground/80">Message:</span> Search in this tab uses Fold semantic
          search, scoped to this memory&apos;s own project. Pick a Fold project to attach to{" "}
          <code className="text-foreground/70">{slug}</code>. Agents will then use that project when they query
          this memory.
        </p>
      </div>

      {loading && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="w-4 h-4 animate-spin" /> Loading Fold projects…
        </div>
      )}

      {error && (
        <span className="inline-flex items-center px-3 py-1.5 rounded-full bg-destructive/10 text-destructive text-xs font-semibold border border-destructive/30">
          Error Code: {error}
        </span>
      )}

      {!loading && projects !== null && projects.length === 0 && (
        <div className="rounded-md border bg-muted/40 px-3 py-2.5 text-sm text-muted-foreground">
          No Fold projects are available yet. Connect a Fold account or attach Fold to a workspace first, then
          come back here.
        </div>
      )}

      {!loading && projects !== null && projects.length > 0 && (
        <div className="flex items-center gap-2">
          <Select value={selectedSlug ?? undefined} onValueChange={(v) => setSelectedSlug(v)}>
            <SelectTrigger className="flex-1">
              <SelectValue placeholder="Pick a Fold project…" />
            </SelectTrigger>
            <SelectContent>
              {projects.map((p) => (
                <SelectItem key={p.id} value={p.slug}>
                  <div className="flex flex-col items-start">
                    <span className="font-medium">{p.name}</span>
                    <span className="text-xs text-muted-foreground">
                      <code>{p.slug}</code>
                      {p.memory_count > 0 && <> · {p.memory_count.toLocaleString()} memories</>}
                    </span>
                  </div>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button onClick={attach} disabled={saving || !selectedSlug}>
            {saving ? (
              <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Attaching…</>
            ) : (
              <>Attach</>
            )}
          </Button>
        </div>
      )}
    </Card>
  );
}

function SearchTab({ detail }: { detail: MemorySystemDetail }) {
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

  // Either identity half counts: a half-binding (UUID only, slug missing)
  // is still an attached, searchable project — rendering it "unattached"
  // while a DEAD binding rendered attached was exactly backwards (RC-E).
  const foldAttached = !!(detail.fold_project || detail.fold_project_id);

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

  if (!foldAttached) {
    return <AttachFoldProjectPanel slug={detail.slug} />;
  }

  return (
    <Card className="rounded-2xl border-border shadow-sm p-6 mt-3 space-y-4">
      <p className="text-sm text-muted-foreground leading-relaxed">
        Semantic search against the Fold project attached to this memory
        (<code className="text-foreground/70">{detail.fold_project}</code>). FTS5 / skills / flows are off here
        on purpose — this is a test of <em>recall from this bank only</em>, the way an agent would experience it.
      </p>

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
            placeholder={`Test query against ${detail.slug}…`}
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
            <div className="space-y-1.5">
              {hits
                .filter((h) => h.file_path)
                .map((h, i) => {
                  const canOpen = !!indexedRoot;
                  const sections = (h.sections ?? []).filter((s) => /^:\d+/.test(s.range));
                  return (
                    <div
                      key={`${h.path}-${i}`}
                      className="border border-border rounded-xl px-3 py-2 hover:bg-muted/40 transition-colors"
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
                          {h.score != null && (
                            <span className="ml-auto text-[10px] text-muted-foreground/60 shrink-0">
                              {h.score.toFixed(2)}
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
                                {s.score != null ? ` ${s.score.toFixed(2)}` : ""}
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
            <ReactMarkdown>{result}</ReactMarkdown>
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
          Try something concrete (a topic, a concept, an entry you remember saving). Results render in the same
          markdown format an agent would receive.
        </p>
      )}
    </Card>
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

const FOLD_HEALTH_UI: Record<string, { dot: string; bg: string; text: string; label: string }> = {
  live: { dot: "bg-emerald-500", bg: "bg-emerald-500/10", text: "text-emerald-600 dark:text-emerald-400", label: "live" },
  half_binding: { dot: "bg-amber-500", bg: "bg-amber-500/10", text: "text-amber-600 dark:text-amber-400", label: "needs repair" },
  stale_root: { dot: "bg-amber-500", bg: "bg-amber-500/10", text: "text-amber-600 dark:text-amber-400", label: "stale root" },
  endpoint_mismatch: { dot: "bg-amber-500", bg: "bg-amber-500/10", text: "text-amber-600 dark:text-amber-400", label: "other endpoint" },
  dead_binding: { dot: "bg-destructive", bg: "bg-destructive/10", text: "text-destructive", label: "project missing" },
  unbound: { dot: "bg-muted-foreground/50", bg: "bg-muted", text: "text-muted-foreground", label: "not attached" },
  unknown: { dot: "bg-muted-foreground/50", bg: "bg-muted", text: "text-muted-foreground", label: "unverified" },
};

function FoldBindingPill({ detail }: { detail: MemorySystemDetail }) {
  const gw = useContext(GatewayContext);
  const [status, setStatus] = useState<MemorySystemFoldStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [repairing, setRepairing] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    getMemorySystemFoldStatus(gw, detail.slug)
      .then((s) => { if (!cancelled) setStatus(s); })
      .catch(() => { if (!cancelled) setStatus(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [gw, detail.slug, detail.updated_at]);

  async function repair() {
    setRepairing(true);
    try {
      const res = await repairMemorySystemFoldBinding(gw, detail.slug);
      const idx = res.indexing;
      if (idx.status === "verify_failed" || idx.status === "error") {
        toast.error("Binding repaired, but indexing could not be verified", { description: idx.error });
      } else if (idx.status === "verified") {
        toast.success("Fold binding repaired", { description: `${idx.memory_count?.toLocaleString() ?? "?"} memories indexed.` });
      } else {
        toast.success("Fold binding repaired", {
          description: idx.status === "reindex_queued" ? "Indexing was queued; give it a little while." : undefined,
        });
      }
      if (res.status) setStatus(res.status);
    } catch (e) {
      toast.error((e as Error)?.message ?? "Repair failed");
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
  if (!status) return null;

  const boundLabel = status.fold_project ?? status.project_slug ?? status.fold_project_id;
  const health = !status.configured && status.health === "unknown" && !boundLabel ? "unbound" : status.health;
  const ui = FOLD_HEALTH_UI[health] ?? FOLD_HEALTH_UI.unknown;
  const repairable = status.configured &&
    (health === "unbound" || health === "half_binding" || health === "stale_root" || health === "dead_binding");

  return (
    <span className="inline-flex items-center gap-1.5 max-w-full">
      <span
        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full ${ui.bg} ${ui.text} max-w-full`}
        title={status.error ?? (status.root_path ? `Indexes ${status.root_path}` : `Expected root ${status.expected_root}`)}
      >
        <span className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${ui.dot}`} />
        <span className="font-semibold shrink-0">Fold:</span>
        {boundLabel && <code className="break-all min-w-0">{boundLabel}</code>}
        <span className="shrink-0">
          {ui.label}
          {status.shared_with_workspace ? " · shared" : ""}
          {status.memory_count != null && (health === "live" || health === "half_binding")
            ? ` · ${status.memory_count.toLocaleString()} memories`
            : ""}
        </span>
      </span>
      {repairable && (
        <Button
          size="sm"
          variant="outline"
          className="h-6 px-2 text-xs shrink-0"
          onClick={() => void repair()}
          disabled={repairing}
          title="Verify-and-heal the Fold binding, then trigger and verify indexing"
        >
          {repairing ? <Loader2 className="w-3 h-3 mr-1 animate-spin" /> : <RefreshCw className="w-3 h-3 mr-1" />}
          {health === "unbound" ? "Attach" : "Repair"}
        </Button>
      )}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Detail view
// ---------------------------------------------------------------------------

function MemoryDetail({ slug, onBack }: { slug: string; onBack: () => void }) {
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

  return (
    <PageShell maxWidth="full">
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
          <Card className="p-5 border-destructive/40 bg-destructive/5">
            <p className="text-sm text-destructive">{error}</p>
          </Card>
        )}

        {detail && (
          <MemoryDetailContent
            detail={detail}
            settings={settings}
            inboxCount={inboxCount}
            sleepRunning={sleepRunning}
            sleepSessionKey={sleepSessionKey}
            onDeleted={onBack}
          />
        )}
      </div>
    </PageShell>
  );
}

function MemoryDetailContent({
  detail,
  settings,
  inboxCount,
  sleepRunning,
  sleepSessionKey,
  onDeleted,
}: {
  detail: MemorySystemDetail;
  settings: MemorySystemSettings | null;
  inboxCount: number;
  sleepRunning: boolean;
  sleepSessionKey: string | null;
  onDeleted: () => void;
}) {
  const gw = useContext(GatewayContext);
  const { enabled: projectsEnabled } = useProject();
  const api = useJobsApi();
  const [activeTab, setActiveTab] = useState<MemoryDetailTab>("readme");
  useAssistDefinitions(
    MEMORY_DETAIL_ASSIST_DEFS,
    `memory-space-${activeTab}`,
    "tab",
  );
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removeFiles, setRemoveFiles] = useState(false);
  const [removing, setRemoving] = useState(false);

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
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [savingTitle, setSavingTitle] = useState(false);

  async function saveTitle() {
    const next = titleDraft.trim();
    if (!next || next === (detail.title ?? "")) { setEditingTitle(false); return; }
    setSavingTitle(true);
    try {
      // The README's first heading IS the title — set_title rewrites it on disk
      // and refreshes the row; the detail refetches via the updated event.
      await setMemorySystemTitle(gw, detail.slug, next);
      toast.success("Title updated");
      setEditingTitle(false);
    } catch (e) {
      toast.error((e as Error)?.message ?? "Failed to update title");
    } finally {
      setSavingTitle(false);
    }
  }

  function openRemoveDialog() {
    setRemoveFiles(false);
    setRemoveOpen(true);
  }

  async function confirmRemove() {
    setRemoving(true);
    try {
      const result = await deleteMemorySystem(gw, detail.slug, { trash: removeFiles });
      if (result.trashed_to) {
        toast.success(`"${detail.slug}" unregistered.`, {
          description: `Files moved to ${result.trashed_to}. Recoverable until .trash/ is purged.`,
        });
      } else {
        toast.success(`"${detail.slug}" unregistered.`, {
          description: `Files left in place (${systemRelativeDir(detail)} under the workspace). You can re-register later.`,
        });
      }
      setRemoveOpen(false);
      onDeleted();
    } catch (e) {
      toast.error(e?.message ?? "Delete failed");
    } finally {
      setRemoving(false);
    }
  }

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
                {editingTitle ? (
                  <span className="flex items-center gap-1.5">
                    <Input
                      value={titleDraft}
                      onChange={(e) => setTitleDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void saveTitle();
                        if (e.key === "Escape") setEditingTitle(false);
                      }}
                      autoFocus
                      disabled={savingTitle}
                      className="h-8 w-56 max-w-full text-base font-semibold"
                    />
                    <Button size="sm" variant="ghost" className="h-8 px-2" onClick={() => void saveTitle()} disabled={savingTitle} title="Save title">
                      {savingTitle ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                    </Button>
                    <Button size="sm" variant="ghost" className="h-8 px-2" onClick={() => setEditingTitle(false)} disabled={savingTitle} title="Cancel">
                      <X className="w-4 h-4" />
                    </Button>
                  </span>
                ) : (
                  <>
                    <h1 className="text-xl font-semibold leading-tight break-words min-w-0">{detail.title ?? detail.slug}</h1>
                    <button
                      type="button"
                      onClick={() => { setTitleDraft(detail.title ?? detail.slug); setEditingTitle(true); }}
                      className="text-muted-foreground hover:text-foreground transition-colors shrink-0"
                      title="Edit title"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                  </>
                )}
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
                {detail.categories.length > 0 && (
                  <span className="inline-flex items-start gap-1.5 px-2.5 py-1 rounded-full bg-muted max-w-full">
                    <span className="font-semibold text-foreground/80 shrink-0">Categories:</span>
                    <span className="text-muted-foreground break-words min-w-0">{detail.categories.join(", ")}</span>
                  </span>
                )}
              </div>
            </div>
          </div>
          <Button variant="destructive" size="sm" onClick={openRemoveDialog} className="shrink-0 self-start">
            <Trash2 className="w-4 h-4 mr-2" /> Remove
          </Button>
        </div>
      </Card>

      <Dialog open={removeOpen} onOpenChange={(o) => { if (!removing) setRemoveOpen(o); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove "{detail.slug}"?</DialogTitle>
            <DialogDescription>
              Unregistering drops this memory system from the registry. Agents will stop seeing it in
              <code className="mx-1 text-foreground/70">context_search</code>and
              <code className="mx-1 text-foreground/70">save_memory</code>routing. You can re-register it later
              if the files are still on disk.
            </DialogDescription>
          </DialogHeader>

          <div className="rounded-md border bg-muted/40 px-3 py-2.5 mt-1">
            <label className="flex items-start gap-3 cursor-pointer">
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
          </div>

          {removeFiles && (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-sm text-destructive">
              <div className="font-medium">Heads up</div>
              <div className="text-xs mt-0.5 text-destructive/90">
                All inbox entries, concept files, events, and contract files (README, READ, WRITE, access.json)
                under this memory system will move to the workspace's <code>.trash/</code> folder. Anything an
                agent saved here that hasn't been consolidated yet goes with it.
              </div>
            </div>
          )}

          <DialogFooter>
            <Button variant="ghost" disabled={removing} onClick={() => setRemoveOpen(false)}>
              Cancel
            </Button>
            <Button
              variant={removeFiles ? "destructive" : "default"}
              disabled={removing}
              onClick={confirmRemove}
            >
              {removing ? (
                <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Removing…</>
              ) : removeFiles ? (
                <><Trash2 className="w-4 h-4 mr-2" /> Unregister and trash files</>
              ) : (
                <><Trash2 className="w-4 h-4 mr-2" /> Unregister</>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Tabs
        value={activeTab}
        onValueChange={(value) => setActiveTab(value as MemoryDetailTab)}
      >
        <TabsList className="max-w-full justify-start overflow-x-auto">
          <TabsTrigger value="readme"><FileText className="w-3.5 h-3.5 mr-1.5" />Readme</TabsTrigger>
          <TabsTrigger value="read"><Eye className="w-3.5 h-3.5 mr-1.5" />Read</TabsTrigger>
          <TabsTrigger value="write"><FileText className="w-3.5 h-3.5 mr-1.5" />Write</TabsTrigger>
          <TabsTrigger value="files"><FolderOpen className="w-3.5 h-3.5 mr-1.5" />Files</TabsTrigger>
          <TabsTrigger value="search"><SearchIcon className="w-3.5 h-3.5 mr-1.5" />Search</TabsTrigger>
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
        <TabsContent value="search">
          <SearchTab detail={detail} />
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
              entityId={detail.slug}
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
  const [thresholdFiles, setThresholdFiles] = useState(settings?.sleep.threshold_files ?? 10);
  const [thresholdMinutes, setThresholdMinutes] = useState(Math.max(60, settings?.sleep.threshold_minutes ?? 60));
  const [enabled, setEnabled] = useState(settings?.sleep.enabled ?? true);
  const [styleSkill, setStyleSkill] = useState(settings?.memory_write_skill ?? "");
  const [saving, setSaving] = useState(false);
  const [triggering, setTriggering] = useState(false);
  const sleepSessionPath = sleepSessionKey
    ? `/chat/${sleepSessionKey.split(":").map(encodeURIComponent).join("/")}`
    : null;

  // Reset when row updates (e.g. operator-edited settings.json on disk)
  useEffect(() => {
    if (!settings) return;
    setThresholdFiles(settings.sleep.threshold_files);
    setThresholdMinutes(Math.max(60, settings.sleep.threshold_minutes));
    setEnabled(settings.sleep.enabled);
    setStyleSkill(settings.memory_write_skill ?? "");
  }, [settings]);

  const isDirty =
    settings != null &&
    (thresholdFiles !== settings.sleep.threshold_files ||
      thresholdMinutes !== Math.max(60, settings.sleep.threshold_minutes) ||
      enabled !== settings.sleep.enabled ||
      (styleSkill.trim() || null) !== settings.memory_write_skill);

  async function save() {
    setSaving(true);
    try {
      await setMemorySystemSettings(gw, slug, {
        sleep: { threshold_files: thresholdFiles, threshold_minutes: thresholdMinutes, enabled },
        memory_write_skill: styleSkill.trim() ? styleSkill.trim() : null,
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
      <blockquote className="border-l-4 border-primary bg-primary/5 px-4 py-3 mb-5 text-sm text-foreground/80 rounded-r-lg">
        Sleep tidies this memory. It reads new entries from the inbox and files them into the right places.{" "}
        <AssistPromptButton
          prompt={`Explain how sleep works for the ${slug} Memory Space, including when it runs and what its safety controls mean.`}
          title="Ask Easy Support about this Memory Space's sleep"
          icon={<MessageCircle aria-hidden className="h-3.5 w-3.5 shrink-0" />}
          className="ml-1 inline-flex items-center gap-1 border-0 bg-transparent p-0 font-medium text-primary underline underline-offset-2 hover:text-primary/80 focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          Ask your agent for more information
        </AssistPromptButton>
      </blockquote>

      {sleepRunning && (
        <div className="flex flex-col gap-3 rounded-md bg-primary/5 border border-primary/30 px-4 py-3 mb-5 sm:flex-row sm:items-center">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <Loader2 className="mt-0.5 w-4 h-4 shrink-0 animate-spin text-primary motion-reduce:animate-none" />
            <div className="min-w-0 text-sm">
              <div className="font-medium text-foreground">Sleeping…</div>
              <div className="text-xs text-muted-foreground">Reading the inbox, preserving useful detail and organising the Memory Space through Engram.</div>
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
        <div className="mb-5 flex items-start gap-3 rounded-md border border-amber-400/50 border-l-4 border-l-amber-400 bg-amber-500/10 px-4 py-3 text-sm">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="min-w-0">
            <div className="font-medium text-foreground">Automatic sleep needs attention</div>
            <p className="mt-1 text-xs text-muted-foreground">{sleepFaultReason ?? "The last run could not safely finish."}</p>
            <p className="mt-1 text-xs text-muted-foreground">Fix the problem, then queue another pass when the global safety controls allow it. A later verified run clears this warning.</p>
          </div>
        </div>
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

      <div className="border-t pt-5 mb-5">
        <Label htmlFor={`style-skill-${slug}`} className="text-sm font-medium">Write protocol skill</Label>
        <p className="text-xs text-muted-foreground mt-0.5 mb-2">
          A <code className="text-xs">memory-style-*</code> skill that carries the canonical writer rules for this system.
          When set, <code className="text-xs">save_memory</code> points the agent at this skill alongside the system's WRITE.md.
          Leave empty to make WRITE.md the only source.
        </p>
        <Input
          id={`style-skill-${slug}`}
          type="text"
          value={styleSkill}
          onChange={(e) => setStyleSkill(e.target.value)}
          placeholder="e.g. memory-style-agent-history"
          className="font-mono text-sm"
        />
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
                min={60}
                value={thresholdFiles}
                onChange={(e) => setThresholdFiles(Math.max(1, parseInt(e.target.value, 10) || 1))}
                disabled={!enabled}
                className="w-24"
              />
              <span className="text-sm text-muted-foreground">files</span>
            </div>
          </div>
          <div>
            <Label htmlFor={`threshold-minutes-${slug}`} className="text-xs text-muted-foreground">…or every</Label>
            <div className="flex items-center gap-2 mt-1">
              <Input
                id={`threshold-minutes-${slug}`}
                type="number"
                min={1}
                value={thresholdMinutes}
                onChange={(e) => setThresholdMinutes(Math.max(60, parseInt(e.target.value, 10) || 60))}
                disabled={!enabled}
                className="w-24"
              />
              <span className="text-sm text-muted-foreground">minutes</span>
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
          <div className="inline-flex items-center gap-2 text-sm font-semibold text-emerald-600">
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
          <ReactMarkdown>{current}</ReactMarkdown>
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

function FilesTab({ detail }: { detail: MemorySystemDetail }) {
  const api = useJobsApi();
  const { selectedProjectId } = useProject();
  const explorerRef = useRef<WorkspaceExplorerHandle>(null);
  const [resolved, setResolved] = useState<{
    workspaceId: string;
    workspaceName: string;
    initialPath: string;
    mounts: NamedWorkspaceDetail["mounts"];
    remotes: WorkspaceRemote[];
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const [workspaces, remotes] = await Promise.all([
          api.listNamedWorkspaces(),
          api.listRemotes(undefined, selectedProjectId),
        ]);
        const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
        const wsPath = norm(detail.workspace_path);
        const sysRoot = norm(detail.system_root);
        const ws = workspaces.find((w) => norm(w.localPath) === wsPath);
        if (!ws) {
          if (!cancelled) {
            setError(
              `No registered workspace matches ${detail.workspace_path}. The memory system points to a workspace that isn't in this gateway's workspace list.`,
            );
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
        setLoading(false);
      } catch (e) {
        if (cancelled) return;
        setError(e?.message ?? "Failed to load workspace.");
        setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [api, detail.workspace_path, detail.system_root, selectedProjectId]);

  if (loading) {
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
    <Card className="rounded-2xl border-border shadow-sm p-4 mt-3">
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
    </Card>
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
          <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4">
            <p className="text-sm text-destructive">{globalError}</p>
            <Button
              type="button"
              variant="outline"
              className="mt-3 min-h-11"
              onClick={() => setReloadGlobal((current) => current + 1)}
            >
              Try again
            </Button>
          </div>
        ) : globalDraft ? (
          <div className="space-y-4">
            <div className="flex min-h-14 items-center justify-between gap-4 rounded-lg border px-4 py-2">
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
                  className="gap-3"
                >
                  <Label
                    htmlFor={`global-memory-use-${slug}`}
                    className={cn(
                      "flex min-h-20 cursor-pointer items-start gap-3 rounded-lg border p-4",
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
                      "flex min-h-20 cursor-pointer items-start gap-3 rounded-lg border p-4",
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
                  <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4">
                    <p className="text-sm font-semibold text-destructive">
                      Global write access affects every agent
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {audience === "public"
                        ? "This is a public Memory Space. Global writes can move untrusted content across the trust boundary."
                        : "Only use this for knowledge that every agent is trusted to change."}
                    </p>
                    <Label className="mt-3 flex min-h-11 cursor-pointer items-center gap-3 text-sm">
                      <Checkbox
                        checked={confirmGlobalWrite}
                        onCheckedChange={(checked) =>
                          setConfirmGlobalWrite(checked === true)
                        }
                      />
                      I understand that every agent can update this Memory Space.
                    </Label>
                  </div>
                ) : null}
              </fieldset>
            ) : null}

            <div className="flex justify-end border-t pt-4">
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
          <div className="divide-y overflow-hidden rounded-lg border">
            {legacyRows.map(([agent, entry]) => {
              const permissions = [
                ...(entry.r ? ["Read"] : []),
                ...(entry.w ? ["Write"] : []),
                ...(entry.s ? ["Legacy search"] : []),
              ];
              return (
                <div
                  key={agent}
                  className="flex min-h-14 flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center"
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
          <p className="rounded-lg border border-dashed p-5 text-sm text-muted-foreground">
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
