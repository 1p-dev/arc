import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Cloud,
  FolderOpen,
  Loader2,
  MoreHorizontal,
  MoreVertical,
  Plus,
  RefreshCw,
  Star,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import {
  useJobsApi,
  type NamedWorkspace,
  type NamedWorkspaceDetail,
  type WorkspaceRemote,
  type OrchestrationEvent,
} from "@/gateway/jobsApi";
import { useGatewayStatus } from "@/gateway/hooks";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import {
  Command,
  CommandInput,
  CommandList,
  CommandItem,
  CommandGroup,
  CommandEmpty,
} from "@/components/ui/command";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import PageShell from "@/components/PageShell";
import ConnectStorageButton from "@/components/ConnectStorageButton";
import { providerLabel } from "@/components/workspace/cloudMountPaths";
import WorkspaceExplorer from "@/components/workspace/WorkspaceExplorer";
import { useWorkspaceRecent } from "@/hooks/useWorkspaceRecent";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { useProject } from "@/contexts/ProjectContext";
import { useProjectLinksState } from "@/hooks/useProjectLinks";
import { projectResourceMatchesProject } from "@/lib/project-resource-scope";
import { workspaceDeletedNotice, workspaceDeleteQuestion } from "@/lib/workspace-delete";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";
import { useProjectActionGuard } from "@/hooks/useProjectActionGuard";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_VISIBLE_TABS = 10;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Overflow picker (searchable dropdown for workspaces beyond the visible tabs)
// ---------------------------------------------------------------------------

interface OverflowPickerProps {
  workspaces: NamedWorkspace[];
  onSelect: (id: string) => void;
}

function WorkspaceOverflowPicker({ workspaces, onSelect }: OverflowPickerProps) {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex items-center px-2.5 py-2 text-sm text-muted-foreground hover:text-foreground border-b-2 border-transparent transition-colors"
          title="More workspaces"
        >
          <MoreHorizontal className="h-4 w-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="p-0 w-64" align="start">
        <Command>
          <CommandInput placeholder="Search workspaces..." />
          <CommandList>
            <CommandEmpty>No workspaces found.</CommandEmpty>
            <CommandGroup>
              {workspaces.map((ws) => (
                <CommandItem
                  key={ws.id}
                  value={ws.name}
                  onSelect={() => {
                    onSelect(ws.id);
                    setOpen(false);
                  }}
                >
                  <FolderOpen className="h-3.5 w-3.5 mr-2 text-muted-foreground" />
                  <span className="truncate">{ws.name}</span>
                  {ws.isDefault && (
                    <Badge variant="default" className="ml-auto text-[11px] py-0">
                      Default
                    </Badge>
                  )}
                  {!ws.isDefault && !ws.isManual && (
                    <Badge variant="secondary" className="ml-auto text-[11px] py-0">
                      Job
                    </Badge>
                  )}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

// ---------------------------------------------------------------------------
// Workspace actions menu (⋮ in the tab bar)
// ---------------------------------------------------------------------------

function WorkspaceActionsMenu({
  workspace,
  mounts,
  syncing,
  deleting,
  onSyncAll,
  onDelete,
  onNewWorkspace,
  createDisabled,
  createReason,
}: {
  workspace: NamedWorkspace | null;
  mounts: NamedWorkspaceDetail["mounts"];
  syncing: boolean;
  deleting: boolean;
  onSyncAll: () => void;
  onDelete: () => void;
  onNewWorkspace: () => void;
  createDisabled: boolean;
  createReason: string | null;
}) {
  const [open, setOpen] = useState(false);

  const handleSyncAll = () => {
    setOpen(false);
    onSyncAll();
  };

  const handleDelete = () => {
    setOpen(false);
    onDelete();
  };

  const handleNewWorkspace = () => {
    if (createDisabled) return;
    setOpen(false);
    onNewWorkspace();
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="ml-auto flex items-center px-2.5 py-2 text-sm text-muted-foreground hover:text-foreground border-b-2 border-transparent transition-colors shrink-0"
          title="Workspace actions"
        >
          <MoreVertical className="h-4 w-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-48 p-2">
        {workspace && mounts.length > 0 && (
          <>
            <button
              type="button"
              onClick={handleSyncAll}
              disabled={syncing}
              className="w-full flex items-center gap-2 px-2 py-1.5 text-sm rounded-md hover:bg-muted transition-colors text-left cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
              Sync all
            </button>
            <div className="h-px bg-border my-1" />
          </>
        )}
        <ProjectActionGuardTooltip reason={createReason} className="w-full">
          <button
            type="button"
            onClick={handleNewWorkspace}
            disabled={createDisabled}
            className="w-full flex items-center gap-2 px-2 py-1.5 text-sm rounded-md hover:bg-muted transition-colors text-left cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            New workspace
          </button>
        </ProjectActionGuardTooltip>
        {workspace && !workspace.isDefault && (
          <>
            <div className="h-px bg-border my-1" />
            <button
              type="button"
              onClick={handleDelete}
              disabled={deleting}
              className="w-full flex items-center gap-2 px-2 py-1.5 text-sm rounded-md hover:bg-muted transition-colors text-left cursor-pointer text-destructive disabled:opacity-50"
            >
              {deleting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
              Delete workspace
            </button>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

// ---------------------------------------------------------------------------
// Active workspace panel (content area for the selected workspace)
// ---------------------------------------------------------------------------

interface ActiveWorkspacePanelProps {
  workspace: NamedWorkspace;
  detail: NamedWorkspaceDetail | null;
  remotes: WorkspaceRemote[];
  onDetailReload: () => void;
  syncRevision: number;
}

function ActiveWorkspacePanel({
  workspace,
  detail,
  remotes,
  onDetailReload,
  syncRevision,
}: ActiveWorkspacePanelProps) {
  const mounts = detail?.mounts ?? [];

  return (
    <WorkspaceExplorer
      namedWorkspaceId={workspace.id}
      mounts={mounts}
      remotes={remotes}
      onMountsChanged={onDetailReload}
      syncRevision={syncRevision}
      mode="full"
    />
  );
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

export function CreateWorkspaceDialog({ open, onOpenChange, onCreated, existingNames }: CreateWorkspaceDialogProps) {
  const api = useJobsApi();
  const { enabled: projectsEnabled, lastProjectId, requireProjectId } = useProject();
  const createGuard = useProjectActionGuard("create");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);

  const reset = () => {
    setName("");
    setDescription("");
  };

  const save = async () => {
    if (createGuard.disabled) return;
    const projectId = projectsEnabled ? requireProjectId() : lastProjectId;
    if (!projectId) return;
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
        [projectId],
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
            <ProjectActionGuardTooltip reason={createGuard.reason}>
              <Button type="button" size="sm" onClick={() => void save()} disabled={saving || createGuard.disabled}>
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                Create
              </Button>
            </ProjectActionGuardTooltip>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Status info menu (⋮ in the status bar)
// ---------------------------------------------------------------------------

function StatusInfoMenu({
  rcloneStatus,
  remotes,
}: {
  rcloneStatus: { running: boolean; version?: string };
  remotes: WorkspaceRemote[];
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" title="System info" className="flex items-center px-2.5 py-2 text-muted-foreground hover:text-foreground transition-colors">
          <MoreVertical className="h-4 w-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-60 p-3 space-y-2">
        <div className="flex items-center gap-2 text-xs">
          {rcloneStatus.running ? (
            <CheckCircle2 className="h-3.5 w-3.5 text-success flex-shrink-0" />
          ) : (
            <AlertCircle className="h-3.5 w-3.5 text-destructive flex-shrink-0" />
          )}
          <span className="text-muted-foreground">
            {rcloneStatus.running
              ? `rclone running${rcloneStatus.version ? ` (${rcloneStatus.version})` : ""}`
              : "rclone not running"}
          </span>
        </div>
        {remotes.length > 0 && (
          <div className="space-y-1">
            <div className="text-xs font-medium text-muted-foreground">Connected remotes</div>
            {remotes.map((remote) => (
              <div key={remote.id} className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Cloud className="h-3 w-3" />
                {providerLabel(remote.provider)}
              </div>
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

const WORKSPACES_ASSIST_DEF = defineAssist({
  id: "workspaces",
  title: "Workspaces",
  coverage: {
    level: "partial",
    notes:
      "Creating, reading, writing, and searching files is supported through the workspace tools; " +
      "uploading from the operator's machine and attaching cloud storage are done on the page.",
  },
  summary:
    "The Workspaces area: the file spaces agents read and write -- documents, data, and the outputs of " +
    "a job. The list shows every workspace (create, pin, attach cloud or a Fold index); a workspace " +
    "opens to a file manager. The assistant can create workspaces and read, write, and search files.",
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

export default function Workspaces() {
  useAssistDefinition(WORKSPACES_ASSIST_DEF, "page");
  const api = useJobsApi();
  const {
    enabled: projectsEnabled,
    ready: projectScopeReady,
    allProjects,
    scopeProjectId,
    lastProjectId,
  } = useProject();
  // Remotes filter on project ACCESS, so a missing id drops every
  // connection-backed remote rather than widening. With Projects disabled,
  // name the project they were created under (what this page sent before the
  // global scope landed) instead of sending nothing.
  const remoteScopeProjectId = projectsEnabled ? scopeProjectId : lastProjectId;
  const createGuard = useProjectActionGuard("create");
  const { membership: projectLinks, ready: projectLinksReady } = useProjectLinksState("workspace");
  const { membership: agentProjectLinks, ready: agentProjectLinksReady } = useProjectLinksState("agent");
  const { status } = useGatewayStatus();
  const [workspaces, setWorkspaces] = useState<NamedWorkspace[]>([]);
  const [remotes, setRemotes] = useState<WorkspaceRemote[]>([]);
  const [rcloneStatus, setRcloneStatus] = useState<{ running: boolean; version?: string }>({ running: false });
  const [loading, setLoading] = useState(true);
  const projectScopeKey = projectScopeReady ? scopeProjectId ?? "all-projects" : "pending";
  const [loadedScopeKey, setLoadedScopeKey] = useState("");
  const activeScopeKeyRef = useRef(projectScopeKey);
  activeScopeKeyRef.current = projectScopeKey;
  const [showCreate, setShowCreate] = useState(false);

  const { lastSelected, recentIds, setActive, promote, removeFromRecent } = useWorkspaceRecent();

  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeDetail, setActiveDetail] = useState<NamedWorkspaceDetail | null>(null);
  const [loadedActiveDetailKey, setLoadedActiveDetailKey] = useState("");
  const activeDetailRequestRef = useRef(0);
  const [syncingFromMenu, setSyncingFromMenu] = useState(false);
  const [deletingFromMenu, setDeletingFromMenu] = useState(false);
  const [syncRevision, setSyncRevision] = useState(0);
  // ── Data loading ──

  const load = useCallback(async () => {
    if (!projectScopeReady) return;
    const requestedScopeKey = projectScopeKey;
    setLoading(true);
    try {
      const [ws, rm, rclone] = await Promise.all([
        api.listNamedWorkspaces(),
        api.listRemotes(undefined, remoteScopeProjectId),
        api.getRcloneStatus(),
      ]);
      if (activeScopeKeyRef.current !== requestedScopeKey) return;
      setWorkspaces(ws.filter((w) => w.kind !== "files"));
      setRemotes(rm);
      setRcloneStatus(rclone);
      setLoadedScopeKey(requestedScopeKey);
    } catch (error) {
      if (activeScopeKeyRef.current === requestedScopeKey) {
        setWorkspaces([]);
        setRemotes([]);
        activeDetailRequestRef.current += 1;
        setActiveId(null);
        setActiveDetail(null);
        setLoadedActiveDetailKey("");
        setLoadedScopeKey(requestedScopeKey);
        toast.error(error instanceof Error ? error.message : "Failed to load workspaces.");
      }
    } finally {
      if (activeScopeKeyRef.current === requestedScopeKey) setLoading(false);
    }
  }, [api, projectScopeKey, projectScopeReady, remoteScopeProjectId]);

  useEffect(() => {
    if (status === "connected") void load();
  }, [status, load]);

  // ── Load detail for the active workspace ──

  const loadActiveDetail = useCallback(async () => {
    const requestGeneration = ++activeDetailRequestRef.current;
    const requestedActiveId = activeId;
    const requestedDetailKey = `${projectScopeKey}\u0000${requestedActiveId ?? ""}`;
    if (!projectScopeReady || !requestedActiveId) {
      setActiveDetail(null);
      setLoadedActiveDetailKey(requestedDetailKey);
      return;
    }
    try {
      const d = await api.getNamedWorkspace(requestedActiveId);
      if (
        activeDetailRequestRef.current !== requestGeneration
        || activeScopeKeyRef.current !== projectScopeKey
        || d.workspace.id !== requestedActiveId
      ) return;
      setActiveDetail(d);
      setLoadedActiveDetailKey(requestedDetailKey);
    } catch {
      if (
        activeDetailRequestRef.current !== requestGeneration
        || activeScopeKeyRef.current !== projectScopeKey
      ) return;
      setActiveDetail(null);
      setLoadedActiveDetailKey(requestedDetailKey);
    }
  }, [activeId, api, projectScopeKey, projectScopeReady]);

  useEffect(() => {
    void loadActiveDetail();
  }, [loadActiveDetail]);

  useOrchestrationEvents(
    useCallback((event: OrchestrationEvent) => {
      if (
        event.type === "workspace.updated" ||
        event.type === "workspace.deleted"
      ) {
        void load();
        if (activeId && (event.workspaceId === activeId || event.entityId === activeId)) {
          void loadActiveDetail();
        }
        return;
      }

      if (event.type === "workspace.files.updated" && activeId && (event.workspaceId === activeId || event.entityId === activeId)) {
        setSyncRevision((value) => value + 1);
        void loadActiveDetail();
      }
    }, [activeId, load, loadActiveDetail]),
  );

  const concreteProjectScope = projectsEnabled && !allProjects && scopeProjectId !== undefined;
  const dataScopeReady = projectScopeReady && loadedScopeKey === projectScopeKey;
  const resourceScopeReady = dataScopeReady
    && (!concreteProjectScope || (projectLinksReady && agentProjectLinksReady));
  const scopedWorkspaces = useMemo(
    () => !resourceScopeReady
      ? []
      : concreteProjectScope
        ? workspaces.filter((workspace) => projectResourceMatchesProject({
            resourceId: workspace.id,
            resourceMembership: projectLinks,
            ownerAgentId: workspace.kind === "agent" ? workspace.agentId : null,
            agentMembership: agentProjectLinks,
            projectId: scopeProjectId,
            global: Boolean(workspace.globalAccess),
          }))
        : workspaces,
    [agentProjectLinks, concreteProjectScope, projectLinks, resourceScopeReady, scopeProjectId, workspaces],
  );
  const scopedRemotes = dataScopeReady ? remotes : [];

  // ── Initial selection after workspaces load ──

  useEffect(() => {
    if (scopedWorkspaces.length === 0) return;
    if (activeId && scopedWorkspaces.some((ws) => ws.id === activeId)) return;

    const lastWs = lastSelected ? scopedWorkspaces.find((ws) => ws.id === lastSelected) : null;
    const defaultWs = scopedWorkspaces.find((ws) => ws.isDefault);
    const initial = lastWs ?? defaultWs ?? scopedWorkspaces[0];
    if (initial) {
      setActiveId(initial.id);
      setActive(initial.id);
    }
  }, [scopedWorkspaces]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Workspace selection ──

  // Select a tab that's already visible -- just switch, don't reorder
  const selectTab = useCallback(
    (id: string) => {
      setActiveId(id);
      setActive(id);
      void api.touchWorkspace(id);
    },
    [setActive, api],
  );

  // Select from the overflow dropdown -- promote into the visible tabs
  const selectFromOverflow = useCallback(
    (id: string) => {
      setActiveId(id);
      promote(id);
    },
    [promote],
  );

  const activeWorkspace = scopedWorkspaces.find((ws) => ws.id === activeId) ?? null;
  const activeDetailKey = `${projectScopeKey}\u0000${activeWorkspace?.id ?? ""}`;
  const scopedActiveDetail = activeWorkspace
    && loadedActiveDetailKey === activeDetailKey
    && activeDetail?.workspace.id === activeWorkspace.id
    ? activeDetail
    : null;

  const handleDeleted = useCallback(() => {
    if (activeId) removeFromRecent(activeId);
    setActiveId(null);
    setActiveDetail(null);
    void load();
  }, [activeId, removeFromRecent, load]);

  const handleMenuSyncAll = useCallback(async () => {
    if (!activeWorkspace || (scopedActiveDetail?.mounts ?? []).length === 0) {
      toast.error("No cloud folders to sync.");
      return;
    }
    setSyncingFromMenu(true);
    try {
      const results = await api.syncWorkspaceAll(activeWorkspace.id);
      const failed = results.filter((r) => r.status === "failed");
      const succeeded = results.filter((r) => r.status === "done");
      if (succeeded.length > 0) {
        setSyncRevision((r) => r + 1);
        void loadActiveDetail();
      }
      if (failed.length === 0) {
        toast.success(`Synced all ${results.length} folder${results.length !== 1 ? "s" : ""}.`);
      } else {
        for (const f of failed) {
          toast.error(`Sync failed — ${f.mountId}${f.error ? `: ${f.error.slice(0, 120)}` : ""}`);
        }
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Sync failed.");
    } finally {
      setSyncingFromMenu(false);
    }
  }, [activeWorkspace, api, loadActiveDetail, scopedActiveDetail]);

  const handleMenuDelete = useCallback(async () => {
    if (!activeWorkspace) return;
    if (!window.confirm(workspaceDeleteQuestion(activeWorkspace.name))) return;
    setDeletingFromMenu(true);
    try {
      const notice = workspaceDeletedNotice(
        activeWorkspace.name,
        await api.deleteNamedWorkspace(activeWorkspace.id),
      );
      toast[notice.tone](notice.text);
      handleDeleted();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete workspace.");
      setDeletingFromMenu(false);
    }
  }, [activeWorkspace, api, handleDeleted]);

  const handleCreated = useCallback(
    (ws: NamedWorkspace) => {
      setShowCreate(false);
      void load().then(() => {
        setActiveId(ws.id);
        promote(ws.id);
      });
    },
    [load, promote],
  );

  // ── Tab computation ──
  // Tabs prioritise manual + default workspaces, but always show at least 5
  // tabs total (filling remaining slots with job-created workspaces if needed).
  // The "..." overflow opens a searchable modal with ALL workspaces.

  const MIN_VISIBLE_TABS = 5;

  const visibleTabs = useMemo(() => {
    if (scopedWorkspaces.length === 0) return [];

    const allMap = new Map(scopedWorkspaces.map((ws) => [ws.id, ws]));
    const ordered: NamedWorkspace[] = [];
    const seen = new Set<string>();

    // Default workspace is always pinned first
    const defaultWs = scopedWorkspaces.find((ws) => ws.isDefault);
    if (defaultWs) {
      ordered.push(defaultWs);
      seen.add(defaultWs.id);
    }

    // Then manual workspaces from recent list
    const manualCandidates = scopedWorkspaces.filter((ws) => ws.isManual && !ws.isDefault);
    const manualMap = new Map(manualCandidates.map((ws) => [ws.id, ws]));
    for (const id of recentIds) {
      if (seen.has(id)) continue;
      const ws = manualMap.get(id);
      if (ws) {
        ordered.push(ws);
        seen.add(id);
      }
    }

    // Then remaining manual workspaces alphabetically
    const remainingManual = manualCandidates
      .filter((ws) => !seen.has(ws.id))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const ws of remainingManual) {
      ordered.push(ws);
      seen.add(ws.id);
    }

    // If we have fewer than MIN_VISIBLE_TABS, fill with other workspaces
    // (recent first, then alphabetical)
    if (ordered.length < Math.min(MIN_VISIBLE_TABS, scopedWorkspaces.length)) {
      for (const id of recentIds) {
        if (ordered.length >= MIN_VISIBLE_TABS) break;
        if (seen.has(id)) continue;
        const ws = allMap.get(id);
        if (ws) {
          ordered.push(ws);
          seen.add(id);
        }
      }

      const remainingAll = scopedWorkspaces
        .filter((ws) => !seen.has(ws.id))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const ws of remainingAll) {
        if (ordered.length >= MIN_VISIBLE_TABS) break;
        ordered.push(ws);
        seen.add(ws.id);
      }
    }

    return ordered.slice(0, MAX_VISIBLE_TABS);
  }, [recentIds, scopedWorkspaces]);

  // Overflow shows ALL workspaces (searchable), not just those beyond the visible tabs
  const overflowWorkspaces = useMemo(() => {
    return scopedWorkspaces.slice().sort((a, b) => {
      // Default first, then manual, then the rest -- alphabetical within each group
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      if (a.isManual !== b.isManual) return a.isManual ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }, [scopedWorkspaces]);

  // ── Render ──

  const stickyHeader = (
    <div className="py-3 flex flex-wrap items-center gap-2 overflow-hidden">
      {scopedRemotes.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {scopedRemotes.map((remote) => (
            <Badge key={remote.id} variant="secondary" className="gap-1.5 truncate">
              <Cloud className="h-3 w-3 shrink-0" />
              {providerLabel(remote.provider)}
            </Badge>
          ))}
        </div>
      )}
      <div className="ml-auto flex items-center gap-2 shrink-0">
        <div className="hidden md:block">
          <ConnectStorageButton onConnected={() => void load()} />
        </div>
        <StatusInfoMenu rcloneStatus={rcloneStatus} remotes={scopedRemotes} />
      </div>
    </div>
  );

  return (
    <PageShell stickyHeader={stickyHeader}>
      <div className="space-y-4">

      {/* Empty state */}
      {(!resourceScopeReady || loading) && scopedWorkspaces.length === 0 ? (
        <div className="rounded-lg border border-border bg-card overflow-hidden">
          {/* Tab bar skeleton */}
          <div className="flex items-stretch border-b border-border px-1">
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="px-4 py-2.5">
                <Skeleton className="h-4 w-20" />
              </div>
            ))}
          </div>
          {/* File explorer skeleton */}
          <div className="p-4 space-y-2">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="flex items-center gap-3 px-2 py-2">
                <Skeleton className="h-4 w-4 rounded" />
                <Skeleton className="h-3.5 flex-1 max-w-[200px]" />
                <Skeleton className="h-3 w-16 ml-auto" />
              </div>
            ))}
          </div>
        </div>
      ) : scopedWorkspaces.length === 0 && !showCreate ? (
        <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center">
          <FolderOpen className="h-8 w-8 text-muted-foreground mx-auto mb-2" />
          <div className="text-sm text-muted-foreground mb-1">No workspaces yet</div>
          <div className="text-xs text-muted-foreground mb-4">
            A default workspace will be created automatically when you connect. Or create one now.
          </div>
          <ProjectActionGuardTooltip reason={createGuard.reason}>
            <Button
              type="button"
              size="sm"
              onClick={() => setShowCreate(true)}
              disabled={createGuard.disabled}
            >
              <Plus className="h-3.5 w-3.5" />
              Create first workspace
            </Button>
          </ProjectActionGuardTooltip>
        </div>
      ) : (
        <>
          {/* Tab bar */}
          <div className="rounded-lg border border-border bg-card overflow-hidden">
            <div className="flex items-stretch border-b border-border overflow-x-auto scrollbar-none">
              {visibleTabs.map((ws) => (
                <button
                  key={ws.id}
                  type="button"
                  onClick={() => selectTab(ws.id)}
                  className={cn(
                    "flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap",
                    activeId === ws.id
                      ? "border-primary text-primary"
                      : "border-transparent text-muted-foreground hover:text-foreground hover:bg-muted/30",
                  )}
                >
                  {ws.name}
                  {ws.isDefault && <Star className="h-3 w-3 text-amber-500 fill-amber-500" />}
                </button>
              ))}

              {scopedWorkspaces.length > visibleTabs.length && (
                <WorkspaceOverflowPicker workspaces={overflowWorkspaces} onSelect={selectFromOverflow} />
              )}

              {/* Workspace actions menu -- replaces the old "New workspace" link */}
              <WorkspaceActionsMenu
                workspace={activeWorkspace}
                mounts={scopedActiveDetail?.mounts ?? []}
                syncing={syncingFromMenu}
                deleting={deletingFromMenu}
                onSyncAll={() => void handleMenuSyncAll()}
                onDelete={() => void handleMenuDelete()}
                onNewWorkspace={() => setShowCreate(true)}
                createDisabled={createGuard.disabled}
                createReason={createGuard.reason}
              />
            </div>

            {/* Active workspace content */}
            {activeWorkspace && (
              <div className="p-4">
                <ActiveWorkspacePanel
                  key={activeWorkspace.id}
                  workspace={activeWorkspace}
                  detail={scopedActiveDetail}
                  remotes={remotes}
                  onDetailReload={() => void loadActiveDetail()}
                  syncRevision={syncRevision}
                />
              </div>
            )}
          </div>
        </>
      )}

      <CreateWorkspaceDialog
        open={showCreate}
        onOpenChange={setShowCreate}
        onCreated={handleCreated}
        existingNames={scopedWorkspaces.map((ws) => ws.name)}
      />

      {scopedRemotes.length === 0 && scopedWorkspaces.length > 0 && (
        <div className="rounded-lg border border-border bg-card px-4 py-3 space-y-2">
          <div className="text-xs font-medium text-muted-foreground">No cloud remotes connected</div>
          <div className="text-xs text-muted-foreground">
            Connect Google Drive or Dropbox to start mapping cloud folders to your workspaces.
          </div>
          <ConnectStorageButton onConnected={() => void load()} />
        </div>
      )}
      </div>
    </PageShell>
  );
}
