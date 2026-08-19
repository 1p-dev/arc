import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, ChevronRight, Cloud, Folder, FolderPlus, Globe, Loader2, X } from "lucide-react";
import { toast } from "sonner";
import {
  useJobsApi,
  type SharePointSite,
  type WorkspaceMountCapacityPreflight,
  type WorkspaceMountPoint,
  type WorkspaceRemote,
  type WorkspaceSyncDirection,
} from "@/gateway/jobsApi";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useProject } from "@/contexts/ProjectContext";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  localSubPathFor,
  mountCoverage,
  providerLabel,
} from "@/components/workspace/cloudMountPaths";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";
import { useProjectActionGuard } from "@/hooks/useProjectActionGuard";

// ---------------------------------------------------------------------------
// CloudFoldersDialog -- the one place to attach cloud folders to a workspace.
// Dropbox-style selective sync: a checkbox tree of the drive; ticked folders
// sync into "<Remote label>/<cloud path>" inside the workspace. Folders that
// are already synced (or contain a synced folder) are disabled, mirroring the
// server-side nested-share ban.
// ---------------------------------------------------------------------------

interface CloudFoldersDialogProps {
  open: boolean;
  workspaceId: string;
  remotes: WorkspaceRemote[];
  /** Existing mounts for this workspace (all remotes). */
  mounts: WorkspaceMountPoint[];
  /** Pre-select a remote, e.g. right after connecting it. */
  initialRemoteId?: string;
  onClose: () => void;
  onChanged: () => void;
}

type NodeState = {
  children?: Array<{ name: string; path: string }>;
  loading: boolean;
  error?: string;
  expanded: boolean;
};

type AttachResult = {
  path: string;
  ok: boolean;
  message?: string;
  warnings?: string[];
};

type PendingCapacityWarning = {
  paths: string[];
  capacity: WorkspaceMountCapacityPreflight;
};

export default function CloudFoldersDialog({
  open,
  workspaceId,
  remotes,
  mounts,
  initialRemoteId,
  onClose,
  onChanged,
}: CloudFoldersDialogProps) {
  const api = useJobsApi();
  const { enabled: projectsEnabled, lastProjectId, requireProjectId } = useProject();
  const projectGuard = useProjectActionGuard();
  const createProjectGuard = useProjectActionGuard("create");
  const projectId = projectsEnabled ? requireProjectId() : lastProjectId;
  const [remoteId, setRemoteId] = useState(initialRemoteId ?? remotes[0]?.id ?? "");
  const [direction, setDirection] = useState<WorkspaceSyncDirection>("bisync");
  const [nodes, setNodes] = useState<Record<string, NodeState>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [creatingIn, setCreatingIn] = useState<string | null>(null);
  const [newFolderName, setNewFolderName] = useState("");
  const [attachPhase, setAttachPhase] = useState<"idle" | "checking" | "attaching">("idle");
  const attaching = attachPhase !== "idle";
  const [results, setResults] = useState<AttachResult[] | null>(null);
  const [capacityBlock, setCapacityBlock] = useState<WorkspaceMountCapacityPreflight | null>(null);
  const [capacityWarning, setCapacityWarning] = useState<PendingCapacityWarning | null>(null);
  const newFolderInputRef = useRef<HTMLInputElement | null>(null);
  // SharePoint: a site attaches as its OWN remote (reusing the OneDrive token),
  // so after adding one it simply appears in the account picker. extraRemotes
  // bridges the gap until the host page reloads the remotes prop (onChanged).
  const [extraRemotes, setExtraRemotes] = useState<WorkspaceRemote[]>([]);
  const [spOpen, setSpOpen] = useState(false);
  const [spQuery, setSpQuery] = useState("");
  const [spSites, setSpSites] = useState<SharePointSite[] | null>(null);
  const [spLoading, setSpLoading] = useState(false);
  const [spAttachingId, setSpAttachingId] = useState<string | null>(null);
  // Each path has its own tree slot, so concurrent loads of different paths
  // can't clobber each other. The only stale response to guard against is one
  // that arrives after the user switched remotes (slow rclone listings).
  const activeRemoteRef = useRef(remoteId);
  activeRemoteRef.current = remoteId;

  const allRemotes = useMemo(() => {
    const known = new Set(remotes.map((r) => r.id));
    return [...remotes, ...extraRemotes.filter((r) => !known.has(r.id))];
  }, [remotes, extraRemotes]);

  const remote = allRemotes.find((r) => r.id === remoteId) ?? null;
  // Any OneDrive connection can browse SharePoint; prefer the selected one.
  const oneDriveSource = useMemo(() => {
    if (remote?.provider === "onedrive") return remote;
    return allRemotes.find((r) => r.provider === "onedrive") ?? null;
  }, [remote, allRemotes]);
  const mountsOnRemote = useMemo(
    () => mounts.filter((m) => m.remoteId === remoteId),
    [mounts, remoteId],
  );

  const searchSites = useCallback(
    (query: string) => {
      if (!oneDriveSource) return;
      setSpLoading(true);
      api
        .listSharePointSites(oneDriveSource.id, query.trim() || undefined)
        .then((sites) => setSpSites(sites))
        .catch((err) => {
          setSpSites([]);
          toast.error(err instanceof Error ? err.message : "Failed to list SharePoint sites.");
        })
        .finally(() => setSpLoading(false));
    },
    [api, oneDriveSource],
  );

  const attachSite = async (site: SharePointSite) => {
    if (projectGuard.disabled || !oneDriveSource || spAttachingId) return;
    setSpAttachingId(site.id);
    try {
      const added = await api.attachSharePointSite(oneDriveSource.id, site.id);
      setExtraRemotes((prev) => [...prev, added]);
      setRemoteId(added.id);
      setSpOpen(false);
      onChanged();
      toast.success(`Added "${added.label || site.name}" — tick the folders to sync.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to add SharePoint site.");
    } finally {
      setSpAttachingId(null);
    }
  };

  const loadChildren = useCallback(
    (path: string) => {
      if (!remoteId || !projectId) return;
      setNodes((prev) => ({
        ...prev,
        [path]: { ...(prev[path] ?? { expanded: true }), loading: true, error: undefined },
      }));
      api
        .listRemoteDir(remoteId, path || undefined, projectId)
        .then((entries) => {
          if (remoteId !== activeRemoteRef.current) return;
          setNodes((prev) => ({
            ...prev,
            [path]: { ...(prev[path] ?? { expanded: true }), children: entries, loading: false },
          }));
        })
        .catch((err) => {
          if (remoteId !== activeRemoteRef.current) return;
          setNodes((prev) => ({
            ...prev,
            [path]: {
              ...(prev[path] ?? { expanded: true }),
              loading: false,
              error: err instanceof Error ? err.message : "Failed to list folders.",
            },
          }));
        });
    },
    [api, projectId, remoteId],
  );

  // Reset when opened or when the remote changes.
  useEffect(() => {
    if (!open) return;
    setRemoteId(initialRemoteId ?? remotes[0]?.id ?? "");
    setDirection("bisync");
    setSelected(new Set());
    setResults(null);
    setCapacityBlock(null);
    setCapacityWarning(null);
    setCreatingIn(null);
    setNewFolderName("");
    setExtraRemotes([]);
    setSpOpen(false);
    setSpQuery("");
    setSpSites(null);
    setSpAttachingId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialRemoteId]);

  useEffect(() => {
    if (!open || !remoteId) return;
    setNodes({ "": { expanded: true, loading: true } });
    setSelected(new Set());
    setResults(null);
    setCapacityBlock(null);
    setCapacityWarning(null);
    loadChildren("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, remoteId]);

  const toggleExpand = (path: string) => {
    const node = nodes[path];
    if (node?.expanded) {
      setNodes((prev) => ({ ...prev, [path]: { ...prev[path], expanded: false } }));
      return;
    }
    setNodes((prev) => ({
      ...prev,
      [path]: { ...(prev[path] ?? { loading: false }), expanded: true },
    }));
    if (!node?.children && !node?.loading) loadChildren(path);
  };

  const ancestorSelected = useCallback(
    (path: string): boolean => {
      if (selected.has("")) return true;
      const segments = path.split("/");
      for (let i = 1; i < segments.length; i++) {
        if (selected.has(segments.slice(0, i).join("/"))) return true;
      }
      return false;
    },
    [selected],
  );

  const toggleSelect = (path: string) => {
    setCapacityBlock(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
        return next;
      }
      // Selecting a folder absorbs any previously selected descendants.
      for (const p of [...next]) {
        if (path === "" || p === path || p.startsWith(`${path}/`)) next.delete(p);
      }
      if (path === "") next.clear();
      next.add(path);
      return next;
    });
  };

  const startCreateFolder = (parentPath: string) => {
    if (createProjectGuard.disabled) return;
    setCreatingIn(parentPath);
    setNewFolderName("");
    if (!nodes[parentPath]?.expanded) toggleExpand(parentPath);
    setTimeout(() => newFolderInputRef.current?.focus(), 50);
  };

  const commitCreateFolder = async () => {
    if (createProjectGuard.disabled || !projectId) return;
    const parentPath = creatingIn;
    const name = newFolderName.trim();
    if (parentPath === null) return;
    if (!name) {
      setCreatingIn(null);
      return;
    }
    if (name.includes("/") || name.includes("\\")) {
      toast.error("Folder name cannot contain slashes.");
      return;
    }
    const fullPath = parentPath ? `${parentPath}/${name}` : name;
    try {
      await api.mkdirRemote(remoteId, fullPath, projectId);
      setCreatingIn(null);
      setNewFolderName("");
      loadChildren(parentPath);
      // Select the new folder in place -- no navigation, it stays visible.
      setSelected((prev) => new Set(prev).add(fullPath));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to create folder.");
    }
  };

  const attachPaths = async (paths: string[], capacityConfirmed: boolean) => {
    if (projectGuard.disabled || !projectId || !remote || paths.length === 0) return;
    setAttachPhase("attaching");
    const out: AttachResult[] = [];
    for (const path of paths) {
      try {
        const res = await api.addMountPoint({
          workspaceId,
          remoteId,
          remotePath: path,
          localSubPath: localSubPathFor(remote, path),
          direction,
          projectId,
          capacityConfirmed,
        });
        out.push({ path, ok: true, warnings: res.warnings });
      } catch (err) {
        out.push({ path, ok: false, message: err instanceof Error ? err.message : "Failed to attach." });
      }
    }
    setAttachPhase("idle");
    setResults(out);
    setSelected(new Set());
    onChanged();
    const failed = out.filter((r) => !r.ok);
    if (failed.length === 0) {
      toast.success(
        `Attached ${out.length} folder${out.length !== 1 ? "s" : ""} — first sync started.`,
      );
    }
  };

  const attach = async () => {
    if (projectGuard.disabled || !projectId || !remote || selected.size === 0) return;
    const paths = [...selected].sort((a, b) => a.localeCompare(b));
    setAttachPhase("checking");
    setCapacityBlock(null);
    try {
      const capacity = await api.preflightMounts({
        workspaceId,
        remoteId,
        remotePaths: paths,
        direction,
        projectId,
      });
      setAttachPhase("idle");
      if (capacity.decision === "block") {
        setCapacityBlock(capacity);
        return;
      }
      if (capacity.decision === "warn") {
        setCapacityWarning({ paths, capacity });
        return;
      }
      await attachPaths(paths, false);
    } catch (err) {
      setAttachPhase("idle");
      toast.error(err instanceof Error ? err.message : "Could not check workspace storage. No folders were attached.");
    }
  };

  const renderCreateRow = (parentPath: string, depth: number) => (
    <div
      key={`create:${parentPath}`}
      className="flex items-center gap-2 px-3 py-1.5 border-b border-border last:border-b-0 bg-accent/30"
      style={{ paddingLeft: `${12 + depth * 18}px` }}
    >
      <FolderPlus className="h-3.5 w-3.5 shrink-0 text-warning" />
      <input
        ref={newFolderInputRef}
        type="text"
        value={newFolderName}
        disabled={createProjectGuard.disabled}
        onChange={(e) => setNewFolderName(e.target.value)}
        placeholder="Folder name"
        className="flex-1 min-w-0 bg-transparent text-xs text-foreground placeholder:text-muted-foreground outline-none"
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void commitCreateFolder();
          }
          if (e.key === "Escape") setCreatingIn(null);
        }}
        onBlur={() => void commitCreateFolder()}
      />
    </div>
  );

  const renderNode = (path: string, name: string, depth: number): JSX.Element[] => {
    const node = nodes[path];
    const coverage = mountCoverage(path, mountsOnRemote);
    const inheritedSelection = path !== "" && ancestorSelected(path);
    const isChecked = selected.has(path) || inheritedSelection;
    const disabled = projectGuard.disabled || attaching || coverage.kind !== "free" || inheritedSelection;

    const rows: JSX.Element[] = [
      <div
        key={path || "<root>"}
        className="group flex items-center gap-2 px-3 py-1.5 text-xs border-b border-border last:border-b-0 hover:bg-accent/50 transition-colors"
        style={{ paddingLeft: `${12 + depth * 18}px` }}
      >
        <button
          type="button"
          onClick={() => toggleExpand(path)}
          className="p-0.5 rounded text-muted-foreground hover:text-foreground cursor-pointer"
          aria-label={node?.expanded ? "Collapse" : "Expand"}
        >
          <ChevronRight
            className={`h-3.5 w-3.5 transition-transform ${node?.expanded ? "rotate-90" : ""}`}
          />
        </button>
        <Checkbox
          checked={isChecked}
          disabled={disabled}
          onCheckedChange={() => toggleSelect(path)}
          aria-label={`Sync ${name}`}
        />
        {path === "" ? (
          <Cloud className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <Folder className="h-3.5 w-3.5 shrink-0 text-warning" />
        )}
        <span className={`truncate ${coverage.kind !== "free" ? "text-muted-foreground" : "text-foreground"}`}>
          {name}
        </span>
        {coverage.kind === "covered" && (
          <span className="ml-1 shrink-0 rounded-full bg-accent px-2 py-0.5 text-[10px] text-muted-foreground">
            Already synced
          </span>
        )}
        {coverage.kind === "contains" && (
          <span className="ml-1 shrink-0 rounded-full bg-accent px-2 py-0.5 text-[10px] text-muted-foreground">
            Contains a synced folder
          </span>
        )}
        {!attaching && coverage.kind !== "covered" && (
          <ProjectActionGuardTooltip reason={createProjectGuard.reason} className="ml-auto">
            <button
              type="button"
              onClick={() => startCreateFolder(path)}
              disabled={createProjectGuard.disabled}
              title={`New folder in ${path === "" ? "drive root" : name}`}
              className="opacity-0 group-hover:opacity-100 inline-flex items-center gap-1 p-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-all cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
            >
              <FolderPlus className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </ProjectActionGuardTooltip>
        )}
      </div>,
    ];

    if (node?.expanded) {
      if (node.loading) {
        rows.push(
          <div
            key={`${path}:loading`}
            className="flex items-center gap-2 px-3 py-1.5 text-xs text-muted-foreground border-b border-border last:border-b-0"
            style={{ paddingLeft: `${30 + depth * 18}px` }}
          >
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            Loading...
          </div>,
        );
      } else if (node.error) {
        rows.push(
          <div
            key={`${path}:error`}
            className="px-3 py-1.5 text-xs text-destructive border-b border-border last:border-b-0"
            style={{ paddingLeft: `${30 + depth * 18}px` }}
          >
            {node.error}
          </div>,
        );
      } else {
        if (creatingIn === path) rows.push(renderCreateRow(path, depth + 1));
        const children = node.children ?? [];
        if (children.length === 0 && creatingIn !== path) {
          rows.push(
            <div
              key={`${path}:empty`}
              className="px-3 py-1.5 text-[11px] text-muted-foreground border-b border-border last:border-b-0"
              style={{ paddingLeft: `${30 + depth * 18}px` }}
            >
              No sub-folders.
            </div>,
          );
        }
        for (const child of children) {
          rows.push(...renderNode(child.path, child.name, depth + 1));
        }
      }
    }

    return rows;
  };

  const selectionCount = selected.size;
  const wholeDrive = selected.has("");

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !attaching) onClose(); }}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <div className="flex items-center gap-2 min-w-0">
            <Cloud className="h-4 w-4 shrink-0 text-muted-foreground" />
            <DialogTitle className="flex-1 truncate">Choose cloud folders to sync</DialogTitle>
            <DialogDescription className="sr-only">
              Choose cloud folders, check their storage requirements, and select how they sync with this workspace.
            </DialogDescription>
          </div>
        </DialogHeader>

        {allRemotes.length === 0 ? (
          <div className="text-sm text-muted-foreground py-4 text-center">
            No cloud storage connected yet. Use “Connect storage” first.
          </div>
        ) : (
          <div className="space-y-4">
            <div>
              <label className="text-xs text-muted-foreground">Account</label>
              <select
                value={remoteId}
                onChange={(e) => setRemoteId(e.target.value)}
                className="mt-1 w-full h-8 rounded-xl border border-border bg-background px-2 text-sm text-foreground"
                disabled={attaching}
              >
                {allRemotes.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label || r.remoteName} ({providerLabel(r.provider)})
                  </option>
                ))}
              </select>
              {oneDriveSource && !spOpen && (
                <ProjectActionGuardTooltip reason={projectGuard.reason}>
                  <button
                    type="button"
                    onClick={() => {
                      setSpOpen(true);
                      setSpQuery("");
                      setSpSites(null);
                      searchSites("");
                    }}
                    className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                    disabled={attaching || projectGuard.disabled}
                  >
                    <Globe className="h-3 w-3" aria-hidden="true" />
                    Add a SharePoint site…
                  </button>
                </ProjectActionGuardTooltip>
              )}
              {oneDriveSource && spOpen && (
                <div className="mt-2 rounded-xl border border-border bg-background p-2 space-y-2">
                  <div className="flex items-center gap-2">
                    <Globe className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <span className="flex-1 text-xs font-medium text-foreground">Add a SharePoint site</span>
                    <button
                      type="button"
                      onClick={() => setSpOpen(false)}
                      className="p-0.5 rounded text-muted-foreground hover:text-foreground cursor-pointer"
                      aria-label="Close SharePoint search"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <input
                    type="text"
                    value={spQuery}
                    onChange={(e) => setSpQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        searchSites(spQuery);
                      }
                    }}
                    placeholder="Search sites (Enter)"
                    className="w-full h-7 rounded-lg border border-border bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground outline-none"
                  />
                  <div className="rounded-lg border border-border overflow-hidden max-h-36 overflow-y-auto">
                    {spLoading ? (
                      <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Searching sites...
                      </div>
                    ) : (spSites ?? []).length === 0 ? (
                      <div className="px-3 py-2 text-[11px] text-muted-foreground">
                        {spSites === null ? "" : "No sites found — try a different search."}
                      </div>
                    ) : (
                      (spSites ?? []).map((site) => (
                        <div
                          key={site.id}
                          className="flex items-center gap-2 px-3 py-1.5 text-xs border-b border-border last:border-b-0 hover:bg-accent/50 transition-colors"
                        >
                          <Globe className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          <div className="flex-1 min-w-0">
                            <div className="truncate text-foreground">{site.name}</div>
                            <div className="truncate text-[10px] text-muted-foreground">{site.webUrl}</div>
                          </div>
                          <ProjectActionGuardTooltip reason={projectGuard.reason}>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-6 px-2 text-[11px]"
                              onClick={() => void attachSite(site)}
                              disabled={projectGuard.disabled || Boolean(spAttachingId)}
                            >
                              {spAttachingId === site.id ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : "Add"}
                            </Button>
                          </ProjectActionGuardTooltip>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>

            <div>
              <div className="flex items-center justify-between">
                <label className="text-xs text-muted-foreground">
                  Tick the folders to sync into this workspace
                </label>
                {remote && (
                  <span className="text-[11px] text-muted-foreground font-mono truncate">
                    → /{localSubPathFor(remote, "")}
                  </span>
                )}
              </div>
              <div className="mt-1 rounded-xl border border-border bg-background overflow-hidden max-h-72 overflow-y-auto">
                {renderNode("", "Entire drive", 0)}
              </div>
            </div>

            <div>
              <label className="text-xs text-muted-foreground">Sync direction</label>
              <select
                value={direction}
                onChange={(e) => {
                  setDirection(e.target.value as WorkspaceSyncDirection);
                  setCapacityBlock(null);
                }}
                className="mt-1 w-full h-8 rounded-xl border border-border bg-background px-2 text-sm text-foreground"
                disabled={attaching}
              >
                <option value="bisync">Two-way (bisync)</option>
                <option value="pull">Download only (cloud → workspace)</option>
                <option value="push">Upload only (workspace → cloud)</option>
              </select>
            </div>

            {capacityBlock && (
              <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/5 px-3 py-2.5">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-destructive">Not enough workspace storage</div>
                    <div className="mt-0.5 text-xs text-muted-foreground">
                      {capacityBlock.message ?? "Choose smaller folders or free some space before syncing."}
                    </div>
                    {capacityBlock.sizelessFiles > 0 && (
                      <div className="mt-1 text-[11px] text-muted-foreground">
                        {capacityBlock.sizelessFiles} cloud item{capacityBlock.sizelessFiles === 1 ? "" : "s"} did not report a size, so the real total may be higher.
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {results && (
              <div className="rounded-xl border border-border bg-background overflow-hidden max-h-40 overflow-y-auto">
                {results.map((r) => (
                  <div
                    key={r.path || "<root>"}
                    className="px-3 py-1.5 text-xs border-b border-border last:border-b-0"
                  >
                    <div className="flex items-center gap-2">
                      {r.ok ? (
                        <Check className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--status-done))]" />
                      ) : (
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-destructive" />
                      )}
                      <span className="font-mono truncate">{r.path || "/ (entire drive)"}</span>
                    </div>
                    {r.message && <div className="mt-0.5 pl-5 text-destructive">{r.message}</div>}
                    {r.warnings?.map((w) => (
                      <div key={w} className="mt-0.5 pl-5 text-[hsl(var(--status-warn))]">{w}</div>
                    ))}
                  </div>
                ))}
              </div>
            )}

            <div className="flex items-center gap-2 pt-1">
              <ProjectActionGuardTooltip reason={projectGuard.reason}>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void attach()}
                  disabled={projectGuard.disabled || attaching || selectionCount === 0}
                >
                  {attaching ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
                  {attachPhase === "checking"
                    ? "Checking storage…"
                    : attachPhase === "attaching"
                      ? "Attaching…"
                      : wholeDrive
                        ? "Sync entire drive"
                        : `Attach ${selectionCount || ""} folder${selectionCount !== 1 ? "s" : ""}`}
                </Button>
              </ProjectActionGuardTooltip>
              <Button type="button" size="sm" variant="ghost" onClick={onClose} disabled={attaching}>
                {results ? "Done" : "Cancel"}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>

      <AlertDialog
        open={capacityWarning !== null}
        onOpenChange={(next) => { if (!next) setCapacityWarning(null); }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Use a large amount of workspace storage?</AlertDialogTitle>
            <AlertDialogDescription>
              {capacityWarning?.capacity.message ?? "This sync may use more than 20% of the currently available workspace storage."}
              {capacityWarning && capacityWarning.capacity.sizelessFiles > 0
                ? ` ${capacityWarning.capacity.sizelessFiles} cloud item${capacityWarning.capacity.sizelessFiles === 1 ? "" : "s"} did not report a size, so the real total may be higher.`
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Choose different folders</AlertDialogCancel>
            <ProjectActionGuardTooltip reason={projectGuard.reason}>
              <AlertDialogAction
                disabled={projectGuard.disabled}
                onClick={() => {
                  if (projectGuard.disabled || !capacityWarning) return;
                  const paths = capacityWarning.paths;
                  setCapacityWarning(null);
                  void attachPaths(paths, true);
                }}
              >
                Attach and sync
              </AlertDialogAction>
            </ProjectActionGuardTooltip>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Dialog>
  );
}
