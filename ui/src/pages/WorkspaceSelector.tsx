import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Bot,
  Brain,
  ChevronLeft,
  ChevronRight,
  Cloud,
  Database,
  FolderOpen,
  GitBranch,
  Link2,
  Loader2,
  Pin,
  PinOff,
  Plus,
  Star,
  Unplug,
} from "lucide-react";
import { toast } from "sonner";
import {
  useJobsApi,
  type FoldProject,
  type FoldStatus,
  type NamedWorkspace,
  type NamedWorkspaceDetail,
  type WorkspaceRemote,
  type OrchestrationEvent,
} from "@/gateway/jobsApi";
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
import PageShell from "@/components/PageShell";
import ConnectStorageButton from "@/components/ConnectStorageButton";
import { providerLabel } from "@/components/workspace/WorkspaceActionsMenu";
import { Skeleton } from "@/components/ui/skeleton";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PAGE_SIZE = 30;

type TypeFilter = "manual" | "job" | "agent" | "all";

const typeFilters: Array<{ label: string; value: TypeFilter }> = [
  { label: "All", value: "all" },
  { label: "Manual", value: "manual" },
  { label: "Agent", value: "agent" },
  { label: "Job", value: "job" },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Create workspace dialog
// ---------------------------------------------------------------------------

interface CreateWorkspaceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (ws: NamedWorkspace) => void;
  existingNames: string[];
}

function CreateWorkspaceDialog({ open, onOpenChange, onCreated, existingNames }: CreateWorkspaceDialogProps) {
  const api = useJobsApi();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);

  const reset = () => {
    setName("");
    setDescription("");
  };

  const save = async () => {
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
      const ws = await api.createNamedWorkspace(trimmed, description.trim() || undefined);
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
              className="mt-1 w-full h-8 rounded-md border border-border bg-background px-2 text-sm text-foreground"
              placeholder="e.g. Client Work, Research"
              value={name}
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
              className="mt-1 w-full h-8 rounded-md border border-border bg-background px-2 text-sm text-foreground"
              placeholder="What this workspace is for"
              value={description}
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
            <Button type="button" size="sm" onClick={() => void save()} disabled={saving}>
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              Create
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Fold overview card
// ---------------------------------------------------------------------------

function FoldOverviewSkeleton() {
  return (
    <div className="rounded-lg border border-border bg-card p-4 flex items-center gap-3">
      <Skeleton className="w-10 h-10 rounded-lg shrink-0" />
      <div className="flex-1 min-w-0 space-y-2">
        <div className="flex items-center gap-2">
          <Skeleton className="h-4 w-10" />
          <Skeleton className="h-3.5 w-24" />
        </div>
        <div className="flex items-center gap-3">
          <Skeleton className="h-3.5 w-20" />
          <Skeleton className="h-3.5 w-16" />
          <Skeleton className="h-3.5 w-16" />
        </div>
      </div>
      <Skeleton className="h-8 w-20 rounded-md shrink-0" />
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
  if (!foldStatus?.configured) return null;

  const totalMemories = foldProjects.reduce((sum, p) => sum + (p.memory_count ?? 0), 0);
  const attached = workspaces.filter((ws) => ws.foldProjectId).length;
  const unattached = workspaces.filter((ws) => !ws.foldProjectId).length;

  return (
    <div className="rounded-lg border border-violet-500/30 bg-violet-500/5 p-3 flex items-center gap-3 overflow-hidden">
      <div className="flex items-center justify-center w-9 h-9 rounded-lg bg-violet-500/15 shrink-0">
        <Brain className="h-4.5 w-4.5 text-violet-500" />
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-foreground">Fold</span>
          <span className="text-xs text-muted-foreground hidden sm:inline">semantic indexing</span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-0.5 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <Database className="h-3 w-3" />
            {foldProjects.length} project{foldProjects.length !== 1 ? "s" : ""}
          </span>
          <span>{totalMemories.toLocaleString()} memories</span>
          <span className="text-violet-500">{attached} attached</span>
          {unattached > 0 && (
            <span className="text-muted-foreground/60">{unattached} unattached</span>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export default function WorkspaceSelector() {
  const navigate = useNavigate();
  const api = useJobsApi();
  const { status } = useGatewayStatus();
  const { query: search } = useHeaderSearch();

  const [workspaces, setWorkspaces] = useState<NamedWorkspace[]>([]);
  const [details, setDetails] = useState<Map<string, NamedWorkspaceDetail>>(new Map());
  const [remotes, setRemotes] = useState<WorkspaceRemote[]>([]);
  const [foldStatus, setFoldStatus] = useState<FoldStatus | null>(null);
  const [foldProjects, setFoldProjects] = useState<FoldProject[]>([]);
  const [foldLoading, setFoldLoading] = useState(true);
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [page, setPage] = useState(0);
  const [disconnectingRemoteId, setDisconnectingRemoteId] = useState<string | null>(null);

  // Reset page when search changes
  const prevSearchRef = useRef(search);
  useEffect(() => {
    if (prevSearchRef.current !== search) {
      prevSearchRef.current = search;
      setPage(0);
    }
  }, [search]);

  // ── Data loading ──

  const loadFold = useCallback(async () => {
    setFoldLoading(true);
    try {
      const s = await api.getFoldStatus();
      setFoldStatus(s);
      if (s.configured) {
        const p = await api.getFoldProjects();
        setFoldProjects(p.projects);
      }
    } catch {
      // Fold not available
    } finally {
      setFoldLoading(false);
    }
  }, [api]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [wsRaw, rm] = await Promise.all([
        api.listNamedWorkspaces(),
        api.listRemotes(),
      ]);
      // Hide the system Notes workspace from the workspace selector -- it's
      // managed by the Notes UI surface (drawer + stickers), not here.
      const ws = wsRaw.filter((w) => !isNotesWorkspace(w));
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
      setDetails(map);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to load workspaces.");
    } finally {
      setLoading(false);
    }
  }, [api]);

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

  const filteredWorkspaces = useMemo(() => {
    let result = workspaces;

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
  }, [workspaces, search, typeFilter]);

  const hasFilters = !!(search || typeFilter !== "all");
  const totalPages = Math.max(1, Math.ceil(filteredWorkspaces.length / PAGE_SIZE));
  const pagedWorkspaces = filteredWorkspaces.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  // ── Handlers ──

  const disconnectRemote = async (remote: WorkspaceRemote) => {
    if (disconnectingRemoteId) return;
    const confirmed = window.confirm(
      `Disconnect ${remote.label || remote.remoteName}? All cloud folders linked to this drive will be unlinked.`,
    );
    if (!confirmed) return;
    setDisconnectingRemoteId(remote.id);
    try {
      await api.disconnectRemote(undefined, remote.id, true);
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

  const handleAttachOne = useCallback(async (wsId: string) => {
    try {
      await api.foldAttach({ workspaceId: wsId });
      toast.success("Fold attached.");
      void load();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to attach Fold.");
    }
  }, [api, load]);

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
  if (!loading && workspaces.length === 0 && !showCreate) {
    return (
      <PageShell>
        <div className="flex items-center justify-center" style={{ minHeight: "calc(100vh - 12rem)" }}>
          <div className="text-center max-w-sm">
            <div className="mx-auto w-14 h-14 rounded-2xl bg-primary/10 flex items-center justify-center mb-5">
              <FolderOpen className="w-7 h-7 text-primary" />
            </div>
            <h2 className="text-lg font-semibold text-foreground mb-2">No workspaces yet</h2>
            <p className="text-sm text-muted-foreground leading-relaxed mb-4">
              A default workspace will be created automatically when you connect. Or create one now.
            </p>
            <Button type="button" size="sm" onClick={() => setShowCreate(true)}>
              <Plus className="h-3.5 w-3.5" />
              Create first workspace
            </Button>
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

  const stickyHeader = (
    <div className="py-2 flex flex-wrap items-center gap-x-2 gap-y-2">
      <div className="flex items-center gap-1.5">
        {typeFilters.map((tf) => (
          <button
            key={tf.value}
            onClick={() => { setTypeFilter(tf.value); setPage(0); }}
            className={`h-8 inline-flex items-center px-3 rounded-md text-xs font-medium transition-colors ${
              typeFilter === tf.value
                ? "bg-primary text-primary-foreground"
                : "bg-muted text-muted-foreground hover:text-foreground"
            }`}
          >
            {tf.label}
          </button>
        ))}
      </div>
      {remotes.length > 0 && (
        <div className="flex items-center gap-1.5">
          {remotes.map((remote) => (
            <Popover key={remote.id}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="h-8 inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/60 px-3 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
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
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  className="w-full h-7 text-xs"
                  disabled={Boolean(disconnectingRemoteId)}
                  onClick={() => void disconnectRemote(remote)}
                >
                  <Unplug className="h-3 w-3" />
                  {disconnectingRemoteId === remote.id ? "Disconnecting..." : "Disconnect"}
                </Button>
              </PopoverContent>
            </Popover>
          ))}
        </div>
      )}
      <div className="ml-auto flex items-center gap-2 shrink-0">
        {filteredWorkspaces.length > 0 && (
          <span className="text-xs text-muted-foreground">
            {filteredWorkspaces.length} workspace{filteredWorkspaces.length !== 1 ? "s" : ""}
          </span>
        )}
        <div className="hidden md:block"><ConnectStorageButton onConnected={() => void load()} className="h-8 text-xs" /></div>
        <Button type="button" size="sm" onClick={() => setShowCreate(true)} className="hidden md:inline-flex h-8 text-xs">
          <Plus className="h-3.5 w-3.5" />
          New workspace
        </Button>
        <Button type="button" size="icon" variant="outline" onClick={() => setShowCreate(true)} className="md:hidden w-8 h-8" title="New workspace">
          <Plus className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );

  return (
    <PageShell stickyHeader={stickyHeader}>
      <div className="space-y-3">
        {/* Loading state */}
        {loading && workspaces.length === 0 && (
          <div className="rounded-lg border border-border bg-card overflow-hidden">
            {Array.from({ length: 8 }).map((_, i) => (
              <div key={i} className="flex items-center gap-3 px-3 py-2.5 border-b border-border/50 last:border-0">
                <Skeleton className="h-4 w-4 rounded shrink-0" />
                <Skeleton className="h-4 flex-1 max-w-[220px]" />
                <Skeleton className="h-4 w-16 hidden md:block" />
                <Skeleton className="h-4 w-14 hidden lg:block" />
                <Skeleton className="h-4 w-14 hidden lg:block" />
                <Skeleton className="h-3 w-14 ml-auto" />
              </div>
            ))}
          </div>
        )}

        {/* No results after filtering */}
        {filteredWorkspaces.length === 0 && !loading && hasFilters && (
          <p className="text-sm text-muted-foreground py-8 text-center">No workspaces match your filters.</p>
        )}

        {/* Fold overview */}
        {foldLoading && !(loading && workspaces.length === 0) && <FoldOverviewSkeleton />}
        {!foldLoading && (
          <FoldOverviewCard workspaces={workspaces} foldStatus={foldStatus} foldProjects={foldProjects} />
        )}

        {/* Workspace table */}
        {pagedWorkspaces.length > 0 && (
          <div className="rounded-lg border border-border bg-card overflow-hidden">
            <table className="w-full text-sm table-fixed">
              <thead className="bg-muted/30 border-b border-border text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 text-left font-medium">Name</th>
                  <th className="px-3 py-2 text-left font-medium w-24 hidden md:table-cell">Type</th>
                  <th className="px-3 py-2 text-left font-medium w-24 hidden lg:table-cell">Mounts</th>
                  <th className="px-3 py-2 text-left font-medium w-32 hidden lg:table-cell">Git</th>
                  <th className="px-3 py-2 text-left font-medium w-24 hidden md:table-cell">Fold</th>
                  <th className="px-3 py-2 text-left font-medium w-20">Last used</th>
                  <th className="px-3 py-2 w-8"></th>
                </tr>
              </thead>
              <tbody>
                {pagedWorkspaces.map((ws) => {
                  const wsDetail = details.get(ws.id);
                  const mountCount = wsDetail?.mounts.length ?? 0;
                  const typeLabel = ws.isDefault
                    ? "Default"
                    : ws.agentId
                      ? "Agent"
                      : ws.isManual
                        ? "Manual"
                        : "Job";
                  const typeClass = ws.isDefault
                    ? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
                    : ws.agentId
                      ? "bg-violet-500/15 text-violet-600 dark:text-violet-400"
                      : ws.isManual
                        ? "bg-muted text-muted-foreground"
                        : "bg-muted text-muted-foreground";
                  return (
                    <tr
                      key={ws.id}
                      onClick={() => { void api.touchWorkspace(ws.id); navigate(`/workspaces/${ws.id}`); }}
                      className="border-b border-border/50 last:border-0 hover:bg-accent transition-colors cursor-pointer group"
                    >
                      <td className="px-3 py-2 min-w-0">
                        <div className="flex items-center gap-2 min-w-0">
                          {ws.agentId
                            ? <Bot className="h-4 w-4 shrink-0 text-violet-500" />
                            : <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" />}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="text-sm font-medium text-foreground truncate">{ws.name}</span>
                              {ws.isDefault && <Star className="h-3 w-3 text-amber-500 fill-amber-500 shrink-0" />}
                            </div>
                            {ws.description && (
                              <div className="text-xs text-muted-foreground truncate">{ws.description}</div>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="px-3 py-2 hidden md:table-cell">
                        <span className={`text-[11px] font-medium px-1.5 py-0.5 rounded ${typeClass}`}>
                          {typeLabel}
                        </span>
                      </td>
                      <td className="px-3 py-2 hidden lg:table-cell text-xs text-muted-foreground">
                        {mountCount > 0 ? `${mountCount} folder${mountCount !== 1 ? "s" : ""}` : "—"}
                      </td>
                      <td className="px-3 py-2 hidden lg:table-cell">
                        {ws.git ? (
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 max-w-full">
                            <GitBranch className="h-3 w-3 shrink-0" />
                            <span className="truncate">{ws.git.branch ?? "detached"}</span>
                            {ws.git.dirty > 0 && <span className="text-orange-500 shrink-0">+{ws.git.dirty}</span>}
                          </span>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2 hidden md:table-cell">
                        {ws.foldProjectId ? (
                          <span
                            className="inline-flex items-center gap-1 text-[11px] font-medium px-1.5 py-0.5 rounded bg-violet-500/15 text-violet-600 dark:text-violet-400"
                            title={ws.foldSubdir
                              ? `Indexed by Fold -- searchable across sessions. Indexed root: <workspace>/${ws.foldSubdir}/`
                              : "Indexed by Fold -- searchable across sessions."}
                          >
                            <Brain className="h-3 w-3" />
                            Attached
                          </span>
                        ) : (
                          <span
                            role="button"
                            tabIndex={0}
                            onClick={(e) => { e.stopPropagation(); void handleAttachOne(ws.id); }}
                            onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.stopPropagation(); e.preventDefault(); void handleAttachOne(ws.id); } }}
                            className="inline-flex items-center gap-1 text-[11px] font-medium px-1.5 py-0.5 rounded bg-muted text-muted-foreground hover:bg-violet-500/15 hover:text-violet-600 dark:hover:text-violet-400 transition-colors cursor-pointer"
                          >
                            <Link2 className="h-3 w-3" />
                            Attach
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-xs text-muted-foreground whitespace-nowrap">
                        {ws.lastUsedAt
                          ? relativeTime(ws.lastUsedAt)
                          : ws.updatedAt
                            ? relativeTime(ws.updatedAt)
                            : "—"}
                      </td>
                      <td className="px-3 py-2 w-8">
                        <span
                          role="button"
                          tabIndex={0}
                          onClick={(e) => { e.stopPropagation(); void handleTogglePin(ws.id, !ws.isPinned); }}
                          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.stopPropagation(); e.preventDefault(); void handleTogglePin(ws.id, !ws.isPinned); } }}
                          className={`inline-flex shrink-0 p-0.5 rounded transition-colors cursor-pointer ${
                            ws.isPinned
                              ? "text-primary hover:text-primary/70"
                              : "text-muted-foreground/40 opacity-0 group-hover:opacity-100 hover:text-foreground"
                          }`}
                          title={ws.isPinned ? "Unpin" : "Pin to top"}
                        >
                          {ws.isPinned ? <Pin className="h-3.5 w-3.5" /> : <PinOff className="h-3.5 w-3.5" />}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="flex items-center justify-center gap-4 pt-2">
            <button
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              disabled={page === 0}
              className="p-1.5 rounded-md border border-border bg-card hover:bg-accent text-muted-foreground disabled:opacity-40 transition-colors"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="text-xs text-muted-foreground">
              {page + 1} / {totalPages}
            </span>
            <button
              onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
              disabled={page >= totalPages - 1}
              className="p-1.5 rounded-md border border-border bg-card hover:bg-accent text-muted-foreground disabled:opacity-40 transition-colors"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Cloud remotes callout */}
        {remotes.length === 0 && workspaces.length > 0 && (
          <div className="rounded-lg border border-border bg-card px-4 py-3 space-y-2">
            <div className="text-xs font-medium text-muted-foreground">No cloud remotes connected</div>
            <div className="text-xs text-muted-foreground">
              Connect Google Drive or Dropbox to start mapping cloud folders to your workspaces.
            </div>
            <ConnectStorageButton onConnected={() => void load()} />
          </div>
        )}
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
