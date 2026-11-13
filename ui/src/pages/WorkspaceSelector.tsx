import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
  Brain,
  Cloud,
  Database,
  FolderOpen,
  HardDrive,
  Loader2,
  Pin,
  Plus,
  Star,
  Unplug,
} from "lucide-react";
import { toast } from "sonner";
import {
  useJobsApi,
  type NamedWorkspace,
  type NamedWorkspaceDetail,
  type WorkspaceRemote,
  type OrchestrationEvent,
} from "@/gateway/jobsApi";
import { useFoldApi, type FoldProject, type FoldStatus } from "@/gateway/foldApi";
import { useGatewayStatus } from "@/gateway/hooks";
import { isNotesWorkspace } from "@/lib/notes-api";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { ResponsiveTab, ResponsiveTabHeader, TabHeaderOverflow } from "@/components/ui/responsive-tab-header";
import PageShell from "@/components/PageShell";
import { PageBackButton } from "@/components/shell/PageBackButton";
import PageHeader from "@/components/PageHeader";
import { useTabRoute } from "@/lib/tab-routes";
import ConnectStorageButton from "@/components/ConnectStorageButton";
import { RowActionsContextMenu, type RowAction } from "@/components/RowActionsMenu";
import { providerLabel } from "@/components/workspace/WorkspaceActionsMenu";
import { Skeleton } from "@/components/ui/skeleton";
import { useAgentsMonitor } from "@/monitors/hooks";
import { useProject } from "@/contexts/ProjectContext";
import { useProjectLinksState } from "@/hooks/useProjectLinks";
import { projectResourceMatchesProject } from "@/lib/project-resource-scope";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import { EMPTY_STATE_BUTTON_SIZE, ProjectScopedEmptyState } from "@/components/ProjectScopedEmptyState";
import { workspacesKind } from "@/components/projects/add-existing-kinds";
import { useAddExisting } from "@/components/projects/AddExistingSheet";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { cn } from "@/lib/utils";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";
import { useProjectActionGuard } from "@/hooks/useProjectActionGuard";
// Constants

const PAGE_SIZE = 30;

type TypeFilter = "manual" | "job" | "agent" | "all";

const WORKSPACE_TYPE_FILTERS: readonly TypeFilter[] = ["all", "manual", "agent", "job"];

const typeFilters: Array<{ label: string; value: TypeFilter }> = [
  { label: "All", value: "all" },
  { label: "Manual", value: "manual" },
  { label: "Agent", value: "agent" },
  { label: "Job", value: "job" },
];
// Helpers

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const secs = Math.floor(diff / 1000);
  if (secs < 60) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function WorkspaceRemoteControl({
  remote,
  busy,
  disconnecting,
  actionDisabled,
  actionReason,
  onDisconnect,
  className,
}: {
  remote: WorkspaceRemote;
  busy: boolean;
  disconnecting: boolean;
  actionDisabled: boolean;
  actionReason: string | null;
  onDisconnect: (remote: WorkspaceRemote) => void;
  className?: string;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/60 px-3 py-1 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground transition-colors cursor-pointer",
            className,
          )}
        >
          <Cloud className="h-3 w-3" />
          {providerLabel(remote.provider)}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-56 p-3 space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-foreground">{providerLabel(remote.provider)}</span>
        </div>
        <div className="space-y-1 text-xs text-muted-foreground">
          {remote.label && <div>{remote.label}</div>}
          <div>Remote: <span className="text-foreground">{remote.remoteName}</span></div>
          <div>Connected: <span className="text-foreground">{relativeTime(remote.createdAt)}</span></div>
        </div>
        <ProjectActionGuardTooltip reason={actionReason}>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            className="w-full h-7 text-xs"
            disabled={busy || actionDisabled}
            onClick={() => onDisconnect(remote)}
          >
            <Unplug className="h-3 w-3" aria-hidden="true" />
            {disconnecting ? "Disconnecting..." : "Disconnect"}
          </Button>
        </ProjectActionGuardTooltip>
      </PopoverContent>
    </Popover>
  );
}
// Create workspace dialog

interface CreateWorkspaceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (ws: NamedWorkspace) => void;
  existingNames: string[];
}

function CreateWorkspaceDialog({ open, onOpenChange, onCreated, existingNames }: CreateWorkspaceDialogProps) {
  const api = useJobsApi();
  const { enabled: projectsEnabled, requireProjectId } = useProject();
  const projectGuard = useProjectActionGuard("create");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);

  const reset = () => {
    setName("");
    setDescription("");
  };

  const save = async () => {
    if (projectGuard.disabled) return;
    const projectId = projectsEnabled ? requireProjectId() : null;
    if (projectsEnabled && !projectId) return;
    const trimmed = name.trim();
    if (!trimmed) {
      toast.error("Enter a workspace name.");
      return;
    }
    if (existingNames.some((n) => n.toLowerCase() === trimmed.toLowerCase())) {
      toast.error(`A workspace named "${trimmed}" already exists.`);
      return;
    }
    setSaving(true);
    try {
      const ws = await api.createNamedWorkspace(
        trimmed,
        description.trim() || undefined,
        projectsEnabled && projectId ? [projectId] : undefined,
      );
      toast.success(`Created "${trimmed}".`);
      reset();
      onCreated(ws);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to create workspace.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New workspace</DialogTitle>
          <DialogDescription>
            A folder will be created at the workspace base path using a slug of this name.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <label className="text-xs text-muted-foreground">Name</label>
            <input
              className="mt-1 w-full h-8 rounded-xl border border-border bg-background px-2 text-sm text-foreground"
              placeholder="e.g. Client Work, Research"
              value={name}
              disabled={projectGuard.disabled}
              onChange={(e) => setName(e.target.value)}
              autoFocus
              onKeyDown={(e) => {
                if (e.key === "Enter") void save();
              }}
            />
          </div>
          <div>
            <label className="text-xs text-muted-foreground">Description (optional)</label>
            <input
              className="mt-1 w-full h-8 rounded-xl border border-border bg-background px-2 text-sm text-foreground"
              placeholder="What this workspace is for"
              value={description}
              disabled={projectGuard.disabled}
              onChange={(e) => setDescription(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void save();
              }}
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => onOpenChange(false)} disabled={saving}>
              Cancel
            </Button>
            <ProjectActionGuardTooltip reason={projectGuard.reason}>
              <Button type="button" size="sm" onClick={() => void save()} disabled={saving || projectGuard.disabled}>
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
                Create
              </Button>
            </ProjectActionGuardTooltip>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
// Fold overview card

function FoldOverviewSkeleton() {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <Skeleton className="h-9 w-9 shrink-0 rounded-lg" />
      <div className="min-w-0 flex-1 space-y-2">
        <Skeleton className="h-3.5 w-20" />
        <Skeleton className="h-3 w-full max-w-44" />
      </div>
    </div>
  );
}

function AnimatedHeight({ children }: { children: ReactNode }) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number>();

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;

    const updateHeight = () => {
      const nextHeight = content.getBoundingClientRect().height;
      setHeight((current) => (
        current !== undefined && Math.abs(current - nextHeight) < 0.5 ? current : nextHeight
      ));
    };

    updateHeight();
    const observer = new ResizeObserver(updateHeight);
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      className="overflow-hidden transition-[height] duration-100 ease-out motion-reduce:transition-none"
      style={{ height }}
    >
      <div ref={contentRef}>{children}</div>
    </div>
  );
}

function FoldOverviewCard({
  workspaces,
  foldStatus,
  foldProjects,
}: {
  workspaces: NamedWorkspace[];
  foldStatus: FoldStatus | null;
  foldProjects: FoldProject[];
}) {
  if (!foldStatus?.configured) {
    return (
      <div className="flex min-w-0 items-center gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted">
          <Brain className="h-4 w-4 text-muted-foreground" />
        </div>
        <div className="min-w-0">
          <div className="text-xs font-semibold text-foreground">Fold</div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            {foldStatus ? "Not configured" : "Unavailable"}
          </div>
        </div>
      </div>
    );
  }

  const totalMemories = foldProjects.reduce((sum, p) => sum + (p.memory_count ?? 0), 0);
  const attached = workspaces.filter((ws) => ws.foldProjectId).length;
  const unattached = workspaces.filter((ws) => !ws.foldProjectId).length;

  return (
    <div className="flex min-w-0 items-center gap-3">
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-icon/12">
        <Brain className="h-4.5 w-4.5 text-brand-icon" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-foreground">Fold</span>
          <span className="hidden text-xs text-muted-foreground sm:inline">search indexing</span>
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <Database className="h-3 w-3" />
            {foldProjects.length} index{foldProjects.length !== 1 ? "es" : ""}
          </span>
          <span>{totalMemories.toLocaleString()} memories</span>
          <span className="text-brand-icon">{attached} attached</span>
          {unattached > 0 && (
            <span className="text-muted-foreground/60">{unattached} unattached</span>
          )}
        </div>
      </div>
    </div>
  );
}
// Main page

const WORKSPACES_ASSIST_DEF = defineAssist({
  id: "workspaces",
  title: "Workspaces",
  coverage: {
    level: "partial",
    notes:
      "Creating, reading, writing, and searching files is fully supported through the workspace tools; " +
      "uploading from the operator's machine, connecting a cloud drive, choosing which folders sync, and " +
      "running a sync are done on the page.",
  },
  summary:
    "The Workspaces list: the file spaces agents read and write -- documents, data, and the outputs of a " +
    "job. Each row opens to a file manager with Files, Cloud sync, and Knowledge tabs. From here the " +
    "operator creates, pins, and deletes workspaces and connects cloud storage (OneDrive, Box, SharePoint, " +
    "Google Drive, Dropbox, WebDAV, S3, SFTP). The assistant can create a workspace and read, write, and " +
    "search files; connecting and syncing a cloud drive are done on the page.",
  skills: ["ui-workspaces"],
  panel: {
    title: "Workspaces",
    placeholder: "Ask about your files and workspaces…",
    greeting: "I can make a workspace, find a file, or read and edit what's in one.",
  },
  prompts: [
    {
      id: "find-in-files",
      label: "Find something in my files",
      mode: "draft",
      prompt: "Search my workspaces for: ",
    },
    {
      id: "new-workspace",
      label: "Make a new workspace",
      prompt: "Help me set up a new workspace. Ask what it's for, then create it.",
    },
  ],
});

export default function WorkspaceSelector() {
  useAssistDefinition(WORKSPACES_ASSIST_DEF, "page");
  const navigate = useNavigate();
  const connectStorageButtonRef = useRef<HTMLButtonElement>(null);
  const pageScrollRef = useRef<HTMLDivElement | null>(null);
  const workspaceSentinelRef = useRef<HTMLDivElement | null>(null);
  const api = useJobsApi();
  const foldApi = useFoldApi();
  const { status } = useGatewayStatus();
  const { query: headerQuery } = useHeaderSearch();
  const { data: agentsData } = useAgentsMonitor();
  const agentById = useMemo(() => {
    const m = new Map<string, NonNullable<typeof agentsData>["agents"][0]>();
    for (const a of (agentsData?.agents ?? [])) m.set(a.id, a);
    return m;
  }, [agentsData]);

  const [workspaces, setWorkspaces] = useState<NamedWorkspace[]>([]);
  const {
    enabled: projectsEnabled,
    ready: projectScopeReady,
    allProjects,
    scopeProjectId,
    lastProjectId,
    requireProjectId,
  } = useProject();
  // Remotes filter on project ACCESS, so a missing id drops every
  // connection-backed remote rather than widening. With Projects disabled,
  // name the project they were created under (what this page sent before the
  // global scope landed) instead of sending nothing.
  const remoteScopeProjectId = projectsEnabled ? scopeProjectId : lastProjectId;
  const projectActionGuard = useProjectActionGuard();
  const createProjectGuard = useProjectActionGuard("create");
  const { membership: projectLinks, ready: projectLinksReady, reload: reloadProjectLinks } = useProjectLinksState("workspace");
  const { membership: agentProjectLinks, ready: agentProjectLinksReady } = useProjectLinksState("agent");
  const [details, setDetails] = useState<Map<string, NamedWorkspaceDetail>>(new Map());
  const [remotes, setRemotes] = useState<WorkspaceRemote[]>([]);
  const [foldStatus, setFoldStatus] = useState<FoldStatus | null>(null);
  const [foldProjects, setFoldProjects] = useState<FoldProject[]>([]);
  const [foldLoading, setFoldLoading] = useState(true);
  const [loading, setLoading] = useState(true);
  const projectScopeKey = projectScopeReady ? scopeProjectId ?? "all-projects" : "pending";
  const [loadedScopeKey, setLoadedScopeKey] = useState("");
  const activeScopeKeyRef = useRef(projectScopeKey);
  activeScopeKeyRef.current = projectScopeKey;
  const [showCreate, setShowCreate] = useState(false);
  const [mobileActionsOpen, setMobileActionsOpen] = useState(false);
  // Each filter is a route: /workspaces/<filter>, with All at the bare path.
  const { tab: typeFilter, setTab: setTypeFilter } = useTabRoute<TypeFilter>({
    basePath: "/workspaces",
    tabs: WORKSPACE_TYPE_FILTERS,
    defaultTab: "all",
  });
  // A filter route (/workspaces/<filter>) carries its own way back to the bare
  // list at every width, as the top bar did for every /workspaces/ path
  // (private-repo/1p/plans/ui-shell/, B1 as overturned); /workspaces itself has nowhere to go
  // back to.
  const onFilterRoute = useLocation().pathname.startsWith("/workspaces/");
  const [disconnectingRemoteId, setDisconnectingRemoteId] = useState<string | null>(null);
  // search when the local input is empty so URL `?q=` deep links still
  // work without having to bypass the header context.
  const search = headerQuery;

  // ── Data loading ──

  const loadFold = useCallback(async () => {
    if (!projectScopeReady) return;
    setFoldLoading(true);
    try {
      const s = await foldApi.getStatus();
      setFoldStatus(s);
      if (s.configured) {
        const p = await foldApi.listProjects();
        setFoldProjects(p.projects);
      }
    } catch {
      // Fold not available
    } finally {
      setFoldLoading(false);
    }
  }, [foldApi, projectScopeReady]);

  const load = useCallback(async () => {
    if (!projectScopeReady) return;
    const requestedScopeKey = projectScopeKey;
    setLoading(true);
    try {
      const [wsRaw, rm] = await Promise.all([
        api.listNamedWorkspaces(),
        api.listRemotes(undefined, remoteScopeProjectId),
      ]);
      // Hide the system Notes workspace from the workspace selector -- it's
      // managed by the Notes UI surface (drawer + stickers), not here.
      const ws = wsRaw.filter((w) => !isNotesWorkspace(w));
      if (activeScopeKeyRef.current !== requestedScopeKey) return;
      setWorkspaces(ws);
      setRemotes(rm);

      // Load details for each workspace (mount counts, etc.)
      const detailResults = await Promise.all(
        ws.map((w) => api.getNamedWorkspace(w.id).catch(() => null)),
      );
      const map = new Map<string, NamedWorkspaceDetail>();
      for (const d of detailResults) {
        if (d) map.set(d.workspace.id, d);
      }
      if (activeScopeKeyRef.current !== requestedScopeKey) return;
      setDetails(map);
      setLoadedScopeKey(requestedScopeKey);
    } catch (error) {
      if (activeScopeKeyRef.current === requestedScopeKey) {
        setWorkspaces([]);
        setRemotes([]);
        setDetails(new Map());
        setLoadedScopeKey(requestedScopeKey);
        toast.error(error instanceof Error ? error.message : "Failed to load workspaces.");
      }
    } finally {
      if (activeScopeKeyRef.current === requestedScopeKey) setLoading(false);
    }
  }, [api, projectScopeKey, projectScopeReady, remoteScopeProjectId]);

  useEffect(() => {
    if (status === "connected") {
      void load();
      void loadFold();
    }
  }, [status, load, loadFold]);

  useOrchestrationEvents(
    useCallback((event: OrchestrationEvent) => {
      if (
        event.type === "workspace.updated" ||
        event.type === "workspace.deleted"
      ) {
        void load();
      }
    }, [load]),
  );

  // ── Filtering ──

  const concreteProjectScope = projectsEnabled && !allProjects && scopeProjectId !== undefined;
  const dataScopeReady = projectScopeReady && loadedScopeKey === projectScopeKey;
  const resourceScopeReady = dataScopeReady
    && (!concreteProjectScope || (projectLinksReady && agentProjectLinksReady));
  const scopedRemotes = dataScopeReady ? remotes : [];
  const projectScopedWorkspaces = useMemo(
    () => !resourceScopeReady
      ? []
      : concreteProjectScope
        ? workspaces.filter((workspace) =>
            projectResourceMatchesProject({
              resourceId: workspace.id,
              resourceMembership: projectLinks,
              ownerAgentId: workspace.kind === "agent" ? workspace.agentId : null,
              agentMembership: agentProjectLinks,
              projectId: scopeProjectId,
              global: Boolean(workspace.globalAccess),
            }),
          )
        : workspaces,
    [agentProjectLinks, concreteProjectScope, projectLinks, resourceScopeReady, scopeProjectId, workspaces],
  );
  const existingWorkspaces = useMemo(() => workspacesKind(workspaces), [workspaces]);
  const headerNewWorkspaceRef = useRef<HTMLButtonElement>(null);
  const addExisting = useAddExisting(existingWorkspaces, {
    makeWith: "New workspace",
    onAdded: reloadProjectLinks,
    returnFocus: () => headerNewWorkspaceRef.current,
  });

  const projectScopedFoldProjects = useMemo(() => {
    const foldProjectIds = new Set(
      projectScopedWorkspaces
        .map((workspace) => workspace.foldProjectId)
        .filter((id): id is string => Boolean(id)),
    );
    return foldProjects.filter((project) => foldProjectIds.has(project.id));
  }, [foldProjects, projectScopedWorkspaces]);

  const filteredWorkspaces = useMemo(() => {
    let result = projectScopedWorkspaces;

    // Type filter
    if (typeFilter === "manual") {
      result = result.filter((ws) => (ws.isDefault || ws.isManual) && !ws.agentId);
    } else if (typeFilter === "agent") {
      result = result.filter((ws) => !!ws.agentId);
    } else if (typeFilter === "job") {
      result = result.filter((ws) => !ws.isDefault && !ws.isManual && !ws.agentId);
    }

    // Text search
    if (search.trim()) {
      const lower = search.toLowerCase();
      result = result.filter(
        (ws) =>
          ws.name.toLowerCase().includes(lower) ||
          (ws.description ?? "").toLowerCase().includes(lower),
      );
    }

    return result;
  }, [projectScopedWorkspaces, search, typeFilter]);

  const hasFilters = !!(search || typeFilter !== "all");

  // Keep the first visible batch in the same render when the list scope
  // changes, so rows from the previous filter never flash under the new tab.
  const revealScope = `${projectScopeKey}\u0000${typeFilter}\u0000${search}`;
  const [revealState, setRevealState] = useState(() => ({
    scope: revealScope,
    count: PAGE_SIZE,
  }));
  if (revealState.scope !== revealScope) {
    setRevealState({ scope: revealScope, count: PAGE_SIZE });
  }
  const visibleCount = revealState.scope === revealScope ? revealState.count : PAGE_SIZE;

  // Pinned workspaces remain fully visible; the main list is progressively
  // revealed in local batches because all workspace data is already loaded.
  const pinnedWorkspaces = filteredWorkspaces.filter((ws) => ws.isPinned);
  const otherWorkspaces = filteredWorkspaces.filter((ws) => !ws.isPinned);
  const visibleOtherWorkspaces = otherWorkspaces.slice(0, visibleCount);
  const hasMoreWorkspaces = visibleCount < otherWorkspaces.length;
  const revealMoreWorkspaces = useCallback(() => {
    if (visibleCount >= otherWorkspaces.length) return;
    setRevealState((current) => {
      const currentCount = current.scope === revealScope ? current.count : PAGE_SIZE;
      const nextCount = Math.min(currentCount + PAGE_SIZE, otherWorkspaces.length);
      if (current.scope === revealScope && current.count === nextCount) return current;
      return { scope: revealScope, count: nextCount };
    });
  }, [otherWorkspaces.length, revealScope, visibleCount]);

  // `visibleCount` changes the callback identity after every batch. That
  // deliberately re-arms the observer when the sentinel is still visible,
  // allowing compact rows to keep filling a tall viewport reliably.
  useInfiniteSentinel(
    workspaceSentinelRef,
    pageScrollRef,
    revealMoreWorkspaces,
    hasMoreWorkspaces,
  );

  // Local batches are synchronous, so a visible sentinel should never sit
  // waiting for another observer edge. Recheck its geometry after each batch
  // and keep revealing until it moves beyond the preload margin or is gone.
  useEffect(() => {
    if (!hasMoreWorkspaces) return;
    const frame = window.requestAnimationFrame(() => {
      const root = pageScrollRef.current;
      const sentinel = workspaceSentinelRef.current;
      if (!root || !sentinel) return;
      const rootBottom = root.getBoundingClientRect().bottom;
      if (sentinel.getBoundingClientRect().top <= rootBottom + 300) {
        revealMoreWorkspaces();
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [hasMoreWorkspaces, revealMoreWorkspaces, visibleCount]);

  // ── Handlers ──

  const disconnectRemote = async (remote: WorkspaceRemote) => {
    if (projectActionGuard.disabled || disconnectingRemoteId) return;
    const projectId = projectsEnabled ? requireProjectId() : lastProjectId;
    if (!projectId) return;
    const confirmed = window.confirm(
      `Disconnect ${remote.label || remote.remoteName}? All cloud folders linked to this drive will be unlinked.`,
    );
    if (!confirmed) return;
    setDisconnectingRemoteId(remote.id);
    try {
      await api.disconnectRemote(undefined, remote.id, true, projectId);
      toast.success(`Disconnected ${remote.label || remote.remoteName}.`);
      void load();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to disconnect remote.");
    } finally {
      setDisconnectingRemoteId(null);
    }
  };

  const handleCreated = useCallback(
    (ws: NamedWorkspace) => {
      setShowCreate(false);
      navigate(`/workspaces/${ws.id}`);
    },
    [navigate],
  );

  const handleTogglePin = useCallback(async (wsId: string, pinned: boolean) => {
    try {
      await api.pinWorkspace(wsId, pinned);
      toast.success(pinned ? "Pinned." : "Unpinned.");
      void load();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to update pin.");
    }
  }, [api, load]);

  // ── Render ──

  // Empty state: no workspaces at all
  if (resourceScopeReady && !loading && workspaces.length === 0 && !showCreate) {
    return (
      <PageShell>
        <div className="flex items-center justify-center" style={{ minHeight: "calc(100vh - 12rem)" }}>
          <div className="text-center max-w-sm">
            <div className="mx-auto w-14 h-14 rounded-lg bg-primary/10 flex items-center justify-center mb-5">
              <FolderOpen className="w-7 h-7 text-primary" />
            </div>
            <h2 className="text-lg font-semibold text-foreground mb-2">No workspaces yet</h2>
            <p className="text-sm text-muted-foreground leading-relaxed mb-4">
              A default workspace will be created automatically when you connect. Or create one now.
            </p>
            <ProjectActionGuardTooltip reason={createProjectGuard.reason}>
              <Button type="button" size="sm" onClick={() => setShowCreate(true)} disabled={createProjectGuard.disabled}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                Create first workspace
              </Button>
            </ProjectActionGuardTooltip>
          </div>
        </div>

        <CreateWorkspaceDialog
          open={showCreate}
          onOpenChange={setShowCreate}
          onCreated={handleCreated}
          existingNames={workspaces.map((ws) => ws.name)}
        />
      </PageShell>
    );
  }

  // A project with none of the workspaces: the empty state's row has a New workspace of its own, so the strip's goes
  // while it shows, in the strip and in its collapsed menu, and the page is not shown two. In All projects the row
  // asks for a project instead, and the strip's New stays.
  const projectEmpty = resourceScopeReady && filteredWorkspaces.length === 0 && !loading && !hasFilters && projectsEnabled;
  const emptyHasNew = projectEmpty && !allProjects;

  const inlineWorkspaceActions = (
    <>
      <ConnectStorageButton
        buttonRef={connectStorageButtonRef}
        onConnected={() => void load()}
        className="gap-1.5 px-3 py-1 text-xs font-medium shadow-none [&>svg]:h-3 [&>svg]:w-3"
      />
      {emptyHasNew ? null : (
        <ProjectActionGuardTooltip reason={createProjectGuard.reason}>
          <button
            ref={headerNewWorkspaceRef}
            type="button"
            onClick={() => setShowCreate(true)}
            disabled={createProjectGuard.disabled}
            className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-primary text-primary-foreground text-xs font-medium hover:bg-primary/90 transition-colors disabled:cursor-not-allowed disabled:opacity-50"
            aria-label="New workspace"
          >
            <Plus className="h-3 w-3" strokeWidth={2.5} aria-hidden="true" />
            <span>New workspace</span>
          </button>
        </ProjectActionGuardTooltip>
      )}
    </>
  );

  const collapsedWorkspaceActions = (
    <TabHeaderOverflow
      label="Workspace actions"
      open={mobileActionsOpen}
      onOpenChange={setMobileActionsOpen}
    >
      <div className="space-y-1">
        <ProjectActionGuardTooltip reason={projectActionGuard.reason} className="w-full">
          <button
            type="button"
            onClick={() => {
              setMobileActionsOpen(false);
              connectStorageButtonRef.current?.click();
            }}
            disabled={projectActionGuard.disabled}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-xs font-medium text-foreground hover:bg-accent transition-colors disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Cloud className="h-3.5 w-3.5" aria-hidden="true" />
            Connect storage
          </button>
        </ProjectActionGuardTooltip>
        {emptyHasNew ? null : (
          <ProjectActionGuardTooltip reason={createProjectGuard.reason} className="w-full">
            <button
              type="button"
              onClick={() => {
                setMobileActionsOpen(false);
                setShowCreate(true);
              }}
              disabled={createProjectGuard.disabled}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-xs font-medium text-foreground hover:bg-accent transition-colors disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              New workspace
            </button>
          </ProjectActionGuardTooltip>
        )}
      </div>
    </TabHeaderOverflow>
  );

  const stickyHeader = (
    <ResponsiveTabHeader
      leading={onFilterRoute ? <PageBackButton to="/workspaces" label="Back to Workspaces" className="mr-2" /> : undefined}
      actions={inlineWorkspaceActions}
      collapsedActions={collapsedWorkspaceActions}
      actionsClassName="gap-2 sm:gap-3"
      onActionsCollapsedChange={(collapsed) => {
        if (!collapsed) setMobileActionsOpen(false);
      }}
    >
      {typeFilters.map((tf) => (
        <ResponsiveTab
          key={tf.value}
          active={typeFilter === tf.value}
          onClick={() => setTypeFilter(tf.value)}
        >
          {tf.label}
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  );

  const renderWorkspaceRow = (ws: NamedWorkspace) => {
    const linkedAgent = ws.agentId ? agentById.get(ws.agentId) : null;
    const subtitle = ws.description
      || (linkedAgent ? `Workspace for the ${linkedAgent.name || linkedAgent.id} agent` : "Workspace");
    const ageIso = ws.lastUsedAt ?? ws.updatedAt ?? null;
    const kindLabel = ws.isDefault
      ? "Default"
      : ws.agentId
        ? "Agent"
        : ws.isManual
          ? "Manual"
          : "Job";

    const openWorkspace = () => {
      void api.touchWorkspace(ws.id);
      navigate(`/workspaces/${ws.id}`);
    };

    const rowActions: RowAction[] = [
      { key: "open", label: "Open workspace", icon: FolderOpen, onSelect: openWorkspace },
      {
        key: "pin",
        label: ws.isPinned ? "Unpin" : "Pin",
        icon: Pin,
        onSelect: () => void handleTogglePin(ws.id, !ws.isPinned),
      },
    ];

    return (
      <RowActionsContextMenu key={ws.id} items={rowActions}>
      <div
        className="flex items-center gap-2 sm:gap-3 rounded-lg border border-border bg-card pl-3 pr-2 sm:pr-3 py-2.5 sm:py-3 transition-all hover:border-brand-icon/40 hover:shadow-[0_4px_18px_-6px_hsl(var(--brand-icon)/0.18)]"
      >
        <button
          type="button"
          onClick={openWorkspace}
          className="shrink-0 w-10 h-10 rounded-full overflow-hidden bg-muted cursor-pointer"
          title={ws.name}
        >
          {linkedAgent ? (
            <img src={getAgentAvatarUrl(linkedAgent)} onError={handleAvatarError(linkedAgent)} alt={linkedAgent.name ?? ws.name} className="w-full h-full object-cover" />
          ) : (
            <div className="w-full h-full flex items-center justify-center bg-brand-icon/10 text-brand-icon font-bold text-sm">
              {ws.name[0]?.toUpperCase() ?? "W"}
            </div>
          )}
        </button>
        <button
          type="button"
          onClick={openWorkspace}
          className="min-w-0 flex-1 text-left cursor-pointer"
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-[14px] font-bold text-foreground truncate leading-tight">{ws.name}</span>
            {ws.isDefault && <Star className="h-3 w-3 text-[hsl(var(--status-warn))] fill-amber-500 shrink-0" />}
          </div>
          <div className="text-[12px] text-muted-foreground truncate leading-tight mt-0.5">{subtitle}</div>
        </button>
        {/* Kind label + date + divider are desktop-only — on mobile the
            kind is already obvious from the filter tabs at the top, and
            the date is low-signal next to the limited row width. */}
        <span className="hidden sm:inline-flex shrink-0 items-center px-3 py-0.5 rounded-full border border-border text-[11px] font-medium text-muted-foreground bg-transparent">
          {kindLabel}
        </span>
        <span className="hidden sm:inline shrink-0 text-[12px] text-muted-foreground tabular-nums">
          {ageIso ? relativeTime(ageIso) : "—"}
        </span>
        <span aria-hidden className="hidden sm:inline shrink-0 w-px h-7 bg-border" />
        <button
          type="button"
          onClick={() => void handleTogglePin(ws.id, !ws.isPinned)}
          className="shrink-0 inline-flex items-center justify-center w-7 h-7 rounded-full hover:bg-muted transition-colors"
          title={ws.isPinned ? "Unpin" : "Pin"}
        >
          <Pin className={cn("h-4 w-4 transition-colors", ws.isPinned ? "text-foreground fill-foreground" : "text-muted-foreground")} />
        </button>
      </div>
      </RowActionsContextMenu>
    );
  };

  return (
    <PageShell
      stickyHeader={stickyHeader}
      fullBleedHeader
      scrollRef={pageScrollRef}
    >
      <div className="space-y-6">
        {/* What this page is. The wrap + basis pair mirrors PageHeader: the
            explain button drops to its own row rather than squeezing the
            sentence into a narrow column when the assist panel is open. */}
        <PageHeader
          icon={HardDrive}
          title="Workspaces"
          description="Workspaces are the file systems your agents use to put their work in, along with your files and anything else you keep there. You can make as many as you want. Agents have their own, which you can use too, and there's a shared one."
          titleAction={(
            <AssistExplainButton
              prompt="Explain what workspaces are in Player One: what they are for, how an agent's own workspace differs from the shared one, and when I should make a new one."
              title="Help with workspaces"
            />
          )}
        />

        <div className="rounded-lg border border-border bg-card p-4">
          <AnimatedHeight>
            {/* Search lives in the title bar; a second box here only asked the
                operator which one to use. */}
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-[minmax(7rem,0.45fr)_minmax(14rem,1fr)_minmax(16rem,1.1fr)] xl:items-stretch">
              <div className="min-w-0 xl:flex xl:flex-col xl:justify-center">
                <div className="text-xs font-semibold text-muted-foreground">Workspaces</div>
                <div className="mt-0.5 text-2xl font-semibold tabular-nums text-foreground">
                  {resourceScopeReady ? projectScopedWorkspaces.length : <Skeleton className="h-7 w-8" />}
                </div>
              </div>

              <div className="min-w-0 sm:border-l sm:border-border sm:pl-4 xl:flex xl:flex-col xl:justify-center">
                <div className="text-xs font-semibold text-foreground">Connected storage</div>
                {!resourceScopeReady ? (
                  <Skeleton className="mt-1.5 h-5 w-28" />
                ) : scopedRemotes.length > 0 ? (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    {scopedRemotes.map((remote) => (
                      <WorkspaceRemoteControl
                        key={remote.id}
                        remote={remote}
                        busy={Boolean(disconnectingRemoteId)}
                        disconnecting={disconnectingRemoteId === remote.id}
                        actionDisabled={projectActionGuard.disabled}
                        actionReason={projectActionGuard.reason}
                        onDisconnect={(value) => void disconnectRemote(value)}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="mt-1 text-xs text-muted-foreground">No cloud drives connected</div>
                )}
              </div>

              <div className="min-w-0 sm:col-span-2 sm:border-t sm:border-border sm:pt-4 xl:col-span-1 xl:flex xl:flex-col xl:justify-center xl:border-l xl:border-t-0 xl:pl-4 xl:pt-0">
                {!resourceScopeReady || foldLoading ? (
                  <FoldOverviewSkeleton />
                ) : (
                  <Link
                    to="/admin/fold"
                    className="block rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label="Open Fold search indexing"
                  >
                    <FoldOverviewCard
                      workspaces={projectScopedWorkspaces}
                      foldStatus={foldStatus}
                      foldProjects={projectScopedFoldProjects}
                    />
                  </Link>
                )}
              </div>
            </div>
          </AnimatedHeight>
        </div>

        {/* Loading skeleton */}
        {(!resourceScopeReady || loading) && projectScopedWorkspaces.length === 0 && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="rounded-lg border border-border bg-card px-4 py-3 flex items-center gap-3">
                <Skeleton className="h-10 w-10 rounded-full" />
                <div className="flex-1 space-y-1.5">
                  <Skeleton className="h-3.5 w-24" />
                  <Skeleton className="h-3 w-40" />
                </div>
                <Skeleton className="h-7 w-7 rounded-full" />
              </div>
            ))}
          </div>
        )}

        {/* No results after filtering */}
        {resourceScopeReady && filteredWorkspaces.length === 0 && !loading && hasFilters && (
          <div className="rounded-lg border border-dashed border-border px-6 py-10 text-center text-sm text-muted-foreground">
            No workspaces match your filters.
          </div>
        )}

        {projectEmpty && (
          <ProjectScopedEmptyState
            icon={FolderOpen}
            noun="workspaces"
            makes
            actions={(
              <>
                <ProjectActionGuardTooltip reason={createProjectGuard.reason}>
                  <Button type="button" size={EMPTY_STATE_BUTTON_SIZE} onClick={() => setShowCreate(true)} disabled={createProjectGuard.disabled}>
                    <Plus aria-hidden="true" className="h-4 w-4" />
                    New workspace
                  </Button>
                </ProjectActionGuardTooltip>
                {addExisting.button}
              </>
            )}
          />
        )}

        {resourceScopeReady && !loading && filteredWorkspaces.length > 0 && (
          <>
            {pinnedWorkspaces.length > 0 && (
              <section className="space-y-3">
                <div className="text-[11px] font-bold uppercase tracking-wider text-foreground">Pinned</div>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                  {pinnedWorkspaces.map(renderWorkspaceRow)}
                </div>
              </section>
            )}

            <section className="space-y-3">
              <div className="text-[11px] font-bold uppercase tracking-wider text-foreground">All workspaces</div>
              {visibleOtherWorkspaces.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-xs text-muted-foreground">
                  {pinnedWorkspaces.length > 0 ? "All workspaces are pinned above." : "No workspaces to show."}
                </div>
              ) : (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                  {visibleOtherWorkspaces.map(renderWorkspaceRow)}
                </div>
              )}

              {hasMoreWorkspaces && (
                <div
                  ref={workspaceSentinelRef}
                  aria-hidden="true"
                  className="h-px"
                />
              )}
            </section>
          </>
        )}
      </div>

      <CreateWorkspaceDialog
        open={showCreate}
        onOpenChange={setShowCreate}
        onCreated={handleCreated}
        existingNames={workspaces.map((ws) => ws.name)}
      />
      {addExisting.sheet}
    </PageShell>
  );
}
