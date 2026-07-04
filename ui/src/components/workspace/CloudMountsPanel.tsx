import { useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Cloud,
  FolderSync,
  Loader2,
  Plus,
  RefreshCw,
  Unlink,
} from "lucide-react";
import { toast } from "sonner";
import {
  useJobsApi,
  type WorkspaceMountPoint,
  type WorkspaceRemote,
} from "@/gateway/jobsApi";
import { providerLabel } from "@/components/workspace/cloudMountPaths";
import { formatRelative } from "@/lib/automations";

// ---------------------------------------------------------------------------
// CloudMountsPanel -- the workspace's cloud shares at a glance (Synology-style
// task list): each mount shows its pairing, direction, and the truth about the
// last sync, including the error text that used to be swallowed.
// ---------------------------------------------------------------------------

interface CloudMountsPanelProps {
  workspaceId: string;
  mounts: WorkspaceMountPoint[];
  remotes: WorkspaceRemote[];
  onAddFolders: () => void;
  onChanged: () => void;
  defaultExpanded?: boolean;
}

const DIRECTION_LABEL: Record<WorkspaceMountPoint["direction"], string> = {
  bisync: "two-way",
  pull: "download",
  push: "upload",
};

function syncStatusBadge(mount: WorkspaceMountPoint): JSX.Element {
  const sync = mount.lastSync;
  if (!sync) {
    return <span className="text-muted-foreground/60">never synced</span>;
  }
  if (sync.status === "running") {
    return (
      <span className="inline-flex items-center gap-1 text-muted-foreground">
        <Loader2 className="h-3 w-3 animate-spin" />
        syncing…
      </span>
    );
  }
  const at = Date.parse(sync.completedAt ?? sync.startedAt);
  const ago = Number.isFinite(at) ? formatRelative(at, Date.now()) : "";
  if (sync.status === "failed") {
    return (
      <span className="text-destructive" title={sync.error}>
        failed {ago}
      </span>
    );
  }
  return <span className="text-[hsl(var(--status-done))]">synced {ago}</span>;
}

export default function CloudMountsPanel({
  workspaceId,
  mounts,
  remotes,
  onAddFolders,
  onChanged,
  defaultExpanded = false,
}: CloudMountsPanelProps) {
  const api = useJobsApi();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [detachingId, setDetachingId] = useState<string | null>(null);
  const [confirmDetachId, setConfirmDetachId] = useState<string | null>(null);

  const remoteById = new Map(remotes.map((r) => [r.id, r]));
  const failedCount = mounts.filter((m) => m.lastSync?.status === "failed").length;

  const syncNow = async (mount: WorkspaceMountPoint) => {
    setSyncingId(mount.id);
    try {
      const results = await api.syncWorkspaceAll(workspaceId, undefined, mount.id);
      const failed = results.find((r) => r.status === "failed");
      if (failed) {
        toast.error(`Sync failed${failed.error ? `: ${failed.error.slice(0, 160)}` : "."}`);
      } else {
        toast.success("Folder synced.");
      }
      onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Sync failed.");
    } finally {
      setSyncingId(null);
    }
  };

  const detach = async (mount: WorkspaceMountPoint) => {
    setDetachingId(mount.id);
    try {
      await api.removeMountPoint(workspaceId, mount.id);
      toast.success("Cloud folder detached (local files are kept).");
      onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to detach.");
    } finally {
      setDetachingId(null);
      setConfirmDetachId(null);
    }
  };

  const hasRemotes = remotes.length > 0;
  if (!hasRemotes && mounts.length === 0) return null;

  return (
    <div className="border-b border-border">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex items-center gap-2 w-full px-3 py-2 text-xs hover:bg-muted/50 transition-colors cursor-pointer"
      >
        {expanded ? (
          <ChevronDown className="h-3 w-3 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3 w-3 text-muted-foreground" />
        )}
        <Cloud className="h-3.5 w-3.5 text-brand-icon" />
        <span className="font-medium">Cloud folders</span>
        {mounts.length > 0 ? (
          <span className="text-muted-foreground">
            {mounts.length} synced folder{mounts.length !== 1 ? "s" : ""}
          </span>
        ) : (
          <span className="text-muted-foreground/60">none attached</span>
        )}
        {failedCount > 0 && (
          <span className="text-destructive">
            {failedCount} failing
          </span>
        )}
      </button>

      {expanded && (
        <div className="px-3 pb-3 space-y-2">
          {mounts.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No cloud folders synced into this workspace yet.
            </p>
          ) : (
            <div className="rounded-xl border border-border bg-background overflow-hidden">
              {mounts.map((mount) => {
                const remote = remoteById.get(mount.remoteId);
                const remoteName = remote
                  ? remote.label || providerLabel(remote.provider)
                  : "unknown remote";
                const busy = syncingId === mount.id || detachingId === mount.id;
                return (
                  <div
                    key={mount.id}
                    className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-xs border-b border-border last:border-b-0"
                  >
                    <FolderSync className="h-3.5 w-3.5 shrink-0 text-warning" />
                    <span className="font-mono truncate" title={`${remoteName}:/${mount.remotePath}`}>
                      {remoteName}:/{mount.remotePath || " (entire drive)"}
                    </span>
                    <span className="text-muted-foreground shrink-0">→</span>
                    <span className="font-mono truncate text-muted-foreground" title={`/${mount.localSubPath}`}>
                      /{mount.localSubPath || ""}
                    </span>
                    <span className="rounded-full bg-accent px-2 py-0.5 text-[10px] text-muted-foreground shrink-0">
                      {DIRECTION_LABEL[mount.direction]}
                    </span>
                    <span className="shrink-0">{syncStatusBadge(mount)}</span>
                    <div className="ml-auto flex items-center gap-1 shrink-0">
                      {confirmDetachId === mount.id ? (
                        <>
                          <span className="text-muted-foreground">Detach?</span>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void detach(mount)}
                            className="px-1.5 py-0.5 rounded text-destructive hover:bg-destructive/10 transition-colors cursor-pointer"
                          >
                            {detachingId === mount.id ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              "Yes"
                            )}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setConfirmDetachId(null)}
                            className="px-1.5 py-0.5 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
                          >
                            No
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={busy || mount.lastSync?.status === "running"}
                            onClick={() => void syncNow(mount)}
                            title="Sync now"
                            className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer disabled:opacity-50"
                          >
                            {syncingId === mount.id ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <RefreshCw className="h-3.5 w-3.5" />
                            )}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setConfirmDetachId(mount.id)}
                            title="Detach (keeps local files)"
                            className="p-1 rounded text-muted-foreground hover:text-destructive hover:bg-accent transition-colors cursor-pointer disabled:opacity-50"
                          >
                            <Unlink className="h-3.5 w-3.5" />
                          </button>
                        </>
                      )}
                    </div>
                    {mount.lastSync?.status === "failed" && mount.lastSync.error && (
                      <div className="basis-full pl-5 text-destructive truncate" title={mount.lastSync.error}>
                        {mount.lastSync.error}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {hasRemotes && (
            <button
              type="button"
              onClick={onAddFolders}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-xl bg-brand-icon text-white hover:bg-violet-700 transition-colors cursor-pointer"
            >
              <Plus className="h-3 w-3" />
              Add folders
            </button>
          )}
        </div>
      )}
    </div>
  );
}
