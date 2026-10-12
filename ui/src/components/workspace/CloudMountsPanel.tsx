import { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  FolderSync,
  History,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Unlink,
  X,
} from "lucide-react";
import { toast } from "sonner";
import {
  useJobsApi,
  type MountSyncProgress,
  type MountSyncRun,
  type WorkspaceMountPoint,
  type WorkspaceRemote,
} from "@/gateway/jobsApi";
import { providerLabel } from "@/components/workspace/cloudMountPaths";
import { formatRelative } from "@/lib/automations";
import { formatBytes } from "@/lib/bytes";
import { stripAnsi } from "@/lib/text";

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

function formatEta(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)}s`;
  const mins = Math.round(seconds / 60);
  if (mins < 90) return `${mins}m`;
  return `${(seconds / 3600).toFixed(1)}h`;
}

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
    // A collision is a benign duplicate-run skip, not a failure the user
    // should worry about -- show it muted, with the tidy sentence on hover.
    if (sync.errorKind === "collision") {
      return (
        <span className="text-muted-foreground" title={sync.friendlyError}>
          skipped {ago}
        </span>
      );
    }
    return (
      <span className="text-destructive" title={sync.friendlyError ?? (sync.error ? stripAnsi(sync.error) : undefined)}>
        failed {ago}
      </span>
    );
  }
  if (sync.status === "unknown") {
    // The rclone job finished but its result expired before it was read
    // (usually a restart mid-sync). Not a failure, and not a confirmed
    // success either -- never render this as "synced".
    return (
      <span className="text-muted-foreground" title={sync.friendlyError}>
        finished, unconfirmed {ago}
      </span>
    );
  }
  return <span className="text-[hsl(var(--status-done))]">synced {ago}</span>;
}

function runStatusIcon(run: MountSyncRun): JSX.Element {
  if (run.status === "running") return <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />;
  if (run.status === "done") return <Check className="h-3 w-3 text-[hsl(var(--status-done))]" />;
  if (run.status === "unknown") return <RefreshCw className="h-3 w-3 text-muted-foreground" />;
  if (run.errorKind === "collision") return <RefreshCw className="h-3 w-3 text-muted-foreground" />;
  return <X className="h-3 w-3 text-destructive" />;
}

function formatDuration(ms?: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const secs = Math.round(ms / 1000);
  if (secs < 90) return `${secs}s`;
  return `${Math.round(secs / 60)}m`;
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
  const [resyncingId, setResyncingId] = useState<string | null>(null);
  const [confirmResyncId, setConfirmResyncId] = useState<string | null>(null);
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

  useEffect(() => {
    if (!expanded) return;
    let cancelled = false;
    const tick = async () => {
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
      if (cancelled) return;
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
    };
    void tick();
    const interval = setInterval(() => { void tick(); }, 4000);
    return () => { cancelled = true; clearInterval(interval); };
  }, [expanded, mounts, api, workspaceId, onChanged]);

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
      toast.success("Full resync started — live progress appears under the folder.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to start full resync.");
    } finally {
      setResyncingId(null);
      setConfirmResyncId(null);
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
        toast.info("A sync for this folder is already running — live progress shows below.");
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
                      ) : confirmResyncId === mount.id ? (
                        <>
                          <span className="text-muted-foreground">Re-scan everything? Can take long.</span>
                          <button
                            type="button"
                            disabled={busy || resyncingId === mount.id}
                            onClick={() => void fullResync(mount)}
                            className="px-1.5 py-0.5 rounded text-foreground hover:bg-accent transition-colors cursor-pointer"
                          >
                            {resyncingId === mount.id ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              "Yes"
                            )}
                          </button>
                          <button
                            type="button"
                            disabled={resyncingId === mount.id}
                            onClick={() => setConfirmResyncId(null)}
                            className="px-1.5 py-0.5 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
                          >
                            No
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => void toggleHistory(mount)}
                            title="Sync history"
                            className={`p-1 rounded transition-colors cursor-pointer hover:bg-accent ${
                              historyForId === mount.id ? "text-foreground bg-accent" : "text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            <History className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={busy || mount.lastSync?.status === "running"}
                            onClick={() => void syncNow(mount)}
                            title="Sync now (incremental)"
                            className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer disabled:opacity-50"
                          >
                            {syncingId === mount.id ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <RefreshCw className="h-3.5 w-3.5" />
                            )}
                          </button>
                          {mount.direction === "bisync" && (
                            <button
                              type="button"
                              disabled={busy || mount.lastSync?.status === "running"}
                              onClick={() => setConfirmResyncId(mount.id)}
                              title="Full resync — re-baseline both sides (slow, use if sync looks wrong)"
                              className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer disabled:opacity-50"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                            </button>
                          )}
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
    {/* Headline problem line: the tidy classified sentence, never raw
        rclone output. Collisions are informational, not alarming. Raw
        detail lives in the tooltip and the history view. */}
                    {mount.lastSync?.status === "failed" && (mount.lastSync.friendlyError || mount.lastSync.error) && (
                      <div
                        className={`basis-full pl-5 truncate ${
                          mount.lastSync.errorKind === "collision" ? "text-muted-foreground" : "text-destructive"
                        }`}
                        title={mount.lastSync.error ? stripAnsi(mount.lastSync.error) : undefined}
                      >
                        {mount.lastSync.friendlyError ?? stripAnsi(mount.lastSync.error ?? "")}
                      </div>
                    )}
                    {historyForId === mount.id && (
                      <div className="basis-full mt-1 rounded-lg border border-border bg-muted/20 overflow-hidden">
                        <div className="px-2.5 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground border-b border-border">
                          Recent syncs
                        </div>
                        {historyLoading && (
                          <div className="flex items-center gap-2 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            Loading…
                          </div>
                        )}
                        {!historyLoading && (historyRuns ?? []).length === 0 && (
                          <div className="px-2.5 py-1.5 text-[11px] text-muted-foreground">No syncs recorded yet.</div>
                        )}
                        {(historyRuns ?? []).map((run) => {
                          const at = Date.parse(run.startedAt);
                          const ago = Number.isFinite(at) ? formatRelative(at, Date.now()) : run.startedAt;
                          const isCollision = run.errorKind === "collision";
                          return (
                            <div
                              key={run.id}
                              className="flex items-center gap-2 px-2.5 py-1 text-[11px] border-b border-border/60 last:border-b-0"
                              title={run.detail}
                            >
                              {runStatusIcon(run)}
                              <span className="text-muted-foreground shrink-0 tabular-nums">{ago}</span>
                              {run.status === "done" && (
                                <span className="text-foreground truncate">
                                  {/* Show 0 B too: a run that moved nothing is exactly
                                      what you want to see, and hiding it made a sync
                                      that transferred nothing look like one that worked. */}
                                  synced{typeof run.bytesTransferred === "number" ? ` · ${formatBytes(run.bytesTransferred)}` : ""}
                                  {run.durationMs ? ` · ${formatDuration(run.durationMs)}` : ""}
                                </span>
                              )}
                              {run.status === "running" && <span className="text-muted-foreground">in progress…</span>}
                              {run.status === "unknown" && (
                                <span className="text-muted-foreground truncate">
                                  {run.friendlyError ?? "finished, result unconfirmed"}
                                </span>
                              )}
                              {run.status === "failed" && (
                                <span className={`truncate ${isCollision ? "text-muted-foreground" : "text-destructive"}`}>
                                  {run.friendlyError ?? "Failed."}
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {(() => {
                      const progress = progressByMount[mount.id];
                      if (!progress?.running) return null;
                      const s = progress.stats;
                      return (
                        <div className="basis-full pl-5 space-y-0.5">
                          <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                            <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                            {progress.liveStatsAvailable === false ? (
                              <span>Files are syncing in the background. Final totals appear when finished.</span>
                            ) : s ? (
                              <span className="truncate">
                                {s.transfers ?? 0}{s.totalTransfers ? `/${s.totalTransfers}` : ""} files
                                {" · "}
                                {formatBytes(s.bytes ?? 0)}{typeof s.totalBytes === "number" && s.totalBytes > 0 ? ` of ${formatBytes(s.totalBytes)}` : ""}
                                {typeof s.speed === "number" && s.speed > 0 ? ` · ${formatBytes(s.speed)}/s` : ""}
                                {typeof s.eta === "number" && s.eta > 0 ? ` · ~${formatEta(s.eta)} left` : ""}
                                {typeof s.checks === "number" && s.checks > 0 ? ` · ${s.checks.toLocaleString()} checked` : ""}
                              </span>
                            ) : (
                              <span>starting…</span>
                            )}
                          </div>
                          {(s?.transferring ?? []).filter((t) => t.name).map((t) => (
                            <div key={t.name} className="flex items-center gap-2 pl-5 text-[11px] font-mono text-muted-foreground/80">
                              <span className="truncate" title={t.name}>{t.name}</span>
                              {typeof t.percentage === "number" && (
                                <span className="shrink-0 tabular-nums">{t.percentage}%</span>
                              )}
                            </div>
                          ))}
                        </div>
                      );
                    })()}
                  </div>
                );
              })}
            </div>
          )}
          {hasRemotes && (
            <button
              type="button"
              onClick={onAddFolders}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-xl bg-primary text-primary-foreground hover:bg-primary/90 transition-colors cursor-pointer"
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
