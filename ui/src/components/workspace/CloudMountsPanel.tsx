import { useCallback, useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import {
  useJobsApi,
  type MountSyncProgress,
  type MountSyncRun,
  type WorkspaceMountPoint,
  type WorkspaceRemote,
} from "@/gateway/jobsApi";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { Button } from "@/components/ui/button";
import { useConfirmDialog } from "@/components/connections/useConfirmDialog";
import { RUN_TABLE_HEADER_FILL } from "@/components/dashboard/run-table-grid";
import { CloudMountRow } from "@/components/workspace/CloudMountRow";
import { mountFolderName } from "@/components/workspace/cloud-mount-status";
import { stripAnsi } from "@/lib/text";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// CloudMountsPanel -- the workspace's synced cloud folders, one row each on the
// Dashboard's card (CloudMountRow): the truth about each folder's last sync,
// including the error text that used to be swallowed, and its live progress.
// Detach and a full resync ask first, in the house dialog (operator, 2026-10-27:
// the old inline Yes/No strip was "old and bad looking").
// ---------------------------------------------------------------------------

interface CloudMountsPanelProps {
  workspaceId: string;
  mounts: WorkspaceMountPoint[];
  remotes: WorkspaceRemote[];
  onAddFolders: () => void;
  onChanged: () => void;
  /** Opens a folder's local copy in the Files tab. */
  onOpenFolder?: (localSubPath: string) => void;
}

export default function CloudMountsPanel({
  workspaceId,
  mounts,
  remotes,
  onAddFolders,
  onChanged,
  onOpenFolder,
}: CloudMountsPanelProps) {
  const api = useJobsApi();
  const { confirm, dialog } = useConfirmDialog("Workspace › Cloud sync › Confirm");
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [detachingId, setDetachingId] = useState<string | null>(null);
  const [resyncingId, setResyncingId] = useState<string | null>(null);
  const [historyForId, setHistoryForId] = useState<string | null>(null);
  const [historyRuns, setHistoryRuns] = useState<MountSyncRun[] | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [progressByMount, setProgressByMount] = useState<Record<string, MountSyncProgress>>({});
  // Mounts to poll live progress for: server-reported running syncs plus
  // anything we just kicked off locally (fire-and-forget resyncs haven't
  // written their operation row yet when the RPC returns).
  const watchedRef = useRef<Map<string, number>>(new Map());
  // A server-started sync can finish without ever entering watchedRef. Throttle
  // detail refreshes while the parent replaces its stale running snapshot.
  const completionRefreshAtRef = useRef<Map<string, number>>(new Map());

  const remoteById = new Map(remotes.map((r) => [r.id, r]));
  const failedCount = mounts.filter((m) => m.lastSync?.status === "failed").length;

  const pollGenRef = useRef(0);
  const tickProgress = useCallback(async () => {
    const gen = pollGenRef.current;
    const now = Date.now();
    const candidates = new Set<string>();
    const serverReportedRunning = new Set<string>();
    for (const m of mounts) {
      if (m.lastSync?.status === "running") {
        candidates.add(m.id);
        serverReportedRunning.add(m.id);
      } else {
        completionRefreshAtRef.current.delete(m.id);
      }
    }
    for (const [id, since] of watchedRef.current) {
      if (now - since > 15 * 60 * 1000) watchedRef.current.delete(id);
      else candidates.add(id);
    }
    if (candidates.size === 0) return;
    const updates: Record<string, MountSyncProgress> = {};
    await Promise.all(
      [...candidates].map(async (id) => {
        try {
          updates[id] = await api.getMountProgress(workspaceId, id);
        } catch {
          /* transient -- keep last known progress */
        }
      }),
    );
    if (pollGenRef.current !== gen) return;
    setProgressByMount((prev) => ({ ...prev, ...updates }));
    let refreshCompletedMounts = false;
    for (const [id, prog] of Object.entries(updates)) {
      const watchedSince = watchedRef.current.get(id);
      const refreshRequestedAt = completionRefreshAtRef.current.get(id) ?? 0;
      if (!prog.running && serverReportedRunning.has(id) && now - refreshRequestedAt > 10_000) {
        completionRefreshAtRef.current.set(id, now);
        watchedRef.current.delete(id);
        refreshCompletedMounts = true;
        continue;
      }
      // Give a just-started action 10s to enqueue before treating
      // "not running" as completion.
      if (!prog.running && watchedSince && now - watchedSince > 10_000) {
        watchedRef.current.delete(id);
        refreshCompletedMounts = true;
      }
    }
    if (refreshCompletedMounts) onChanged();
  }, [mounts, api, workspaceId, onChanged]);

  useEffect(() => {
    pollGenRef.current += 1;
    void tickProgress();
    return () => {
      pollGenRef.current += 1;
    };
  }, [tickProgress]);

  useVisiblePolling(() => {
    void tickProgress();
  }, true, 4000);

  const toggleHistory = async (mount: WorkspaceMountPoint) => {
    if (historyForId === mount.id) {
      setHistoryForId(null);
      setHistoryRuns(null);
      return;
    }
    setHistoryForId(mount.id);
    setHistoryRuns(null);
    setHistoryLoading(true);
    try {
      setHistoryRuns(await api.getMountHistory(workspaceId, mount.id, 10));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to load sync history.");
      setHistoryForId(null);
    } finally {
      setHistoryLoading(false);
    }
  };

  const fullResync = async (mount: WorkspaceMountPoint) => {
    setResyncingId(mount.id);
    try {
      await api.resyncMount(workspaceId, mount.id);
      watchedRef.current.set(mount.id, Date.now());
      toast.success("Full resync started. Live progress shows under the folder.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to start full resync.");
    } finally {
      setResyncingId(null);
    }
  };

  const syncNow = async (mount: WorkspaceMountPoint) => {
    setSyncingId(mount.id);
    watchedRef.current.set(mount.id, Date.now());
    try {
      const results = await api.syncWorkspaceAll(workspaceId, undefined, mount.id);
      const failed = results.find((r) => r.status === "failed");
      const alreadyRunning = results.find((r) => r.status === "running");
      if (failed) {
        toast.error(`Sync failed${failed.error ? `: ${stripAnsi(failed.error).slice(0, 160)}` : "."}`);
      } else if (alreadyRunning) {
        toast.info("A sync for this folder is already running. Live progress shows under it.");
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
    }
  };

  const hasRemotes = remotes.length > 0;

  const askFullResync = async (mount: WorkspaceMountPoint) => {
    const go = await confirm({
      title: `Fully resync ${mountFolderName(mount)}?`,
      description:
        "Both sides are compared file by file and set in step again. It changes nothing a normal sync would not, and can take a long time on a large folder.",
      action: "Start full resync",
      tone: "default",
    });
    if (go) await fullResync(mount);
  };

  const askDetach = async (mount: WorkspaceMountPoint) => {
    const go = await confirm({
      title: `Detach ${mountFolderName(mount)}?`,
      description: "It stops syncing. The files already in this workspace stay, and nothing in the cloud is deleted.",
      action: "Detach",
    });
    if (go) await detach(mount);
  };

  return (
    <div className="overflow-hidden rounded-2xl bg-card shadow-surface">
      <div className={cn(RUN_TABLE_HEADER_FILL, "flex min-h-10 items-center gap-2 border-b border-border px-4 py-1.5 text-xs")}>
        <span className="font-semibold text-foreground">Synced folders</span>
        {mounts.length > 0 ? <span className="tabular-nums text-muted-foreground">{mounts.length}</span> : null}
        {failedCount > 0 ? <span className="text-destructive">{failedCount} failing</span> : null}
        {hasRemotes ? (
          <Button type="button" variant="ghost" size="sm" onClick={onAddFolders} className="ml-auto h-7 gap-1 px-2 text-xs">
            <Plus className="h-3.5 w-3.5" />
            Add folders
          </Button>
        ) : null}
      </div>
      <ul aria-label="Synced folders">
        {mounts.length === 0 ? (
          <li className="px-4 py-7 text-center text-sm text-muted-foreground">
            {hasRemotes
              ? "No folders sync into this workspace yet. Add folders to choose some."
              : "No cloud storage connected yet. Connect storage, then choose its folders."}
          </li>
        ) : (
          mounts.map((mount) => (
            <CloudMountRow
              key={mount.id}
              mount={mount}
              remote={remoteById.get(mount.remoteId)}
              progress={progressByMount[mount.id]}
              syncing={syncingId === mount.id}
              busy={syncingId === mount.id || detachingId === mount.id || resyncingId === mount.id}
              history={{ open: historyForId === mount.id, runs: historyRuns, loading: historyLoading }}
              onSync={() => void syncNow(mount)}
              onToggleHistory={() => void toggleHistory(mount)}
              onFullResync={() => void askFullResync(mount)}
              onDetach={() => void askDetach(mount)}
              {...(onOpenFolder ? { onOpenFolder } : {})}
            />
          ))
        )}
      </ul>
      {dialog}
    </div>
  );
}
