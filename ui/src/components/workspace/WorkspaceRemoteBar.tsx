import { useCallback, useEffect, useMemo, useState } from "react";
import { Cloud, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import ConnectStorageButton from "@/components/ConnectStorageButton";
import { useJobsApi, type WorkspaceRemote, type WorkspaceSyncStatus } from "@/gateway/jobsApi";
import { providerLabel } from "@/components/workspace/cloudMountPaths";
import { useProject } from "@/contexts/ProjectContext";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";
import { useProjectActionGuard } from "@/hooks/useProjectActionGuard";

interface WorkspaceRemoteBarProps {
  jobId: string;
  onSyncComplete?: () => void;
}

function formatLastSync(status?: WorkspaceSyncStatus): string {
  if (!status) return "Never";
  const stamp = status.completedAt || status.startedAt;
  const dt = new Date(stamp);
  const at = Number.isNaN(dt.getTime()) ? stamp : dt.toLocaleString();
  if (status.status === "failed") return `Failed (${at})`;
  if (status.status === "running") return "Running";
  return at;
}

export default function WorkspaceRemoteBar({ jobId, onSyncComplete }: WorkspaceRemoteBarProps) {
  const api = useJobsApi();
  const { enabled: projectsEnabled, lastProjectId, requireProjectId } = useProject();
  const projectGuard = useProjectActionGuard();
  const projectId = projectsEnabled ? requireProjectId() : lastProjectId;
  const [remotes, setRemotes] = useState<WorkspaceRemote[]>([]);
  const [syncingRemoteId, setSyncingRemoteId] = useState<string | null>(null);
  const [disconnectingRemoteId, setDisconnectingRemoteId] = useState<string | null>(null);
  const [statusByRemote, setStatusByRemote] = useState<Record<string, WorkspaceSyncStatus | undefined>>({});
  const [loading, setLoading] = useState(false);
  const [syncPathByRemote, setSyncPathByRemote] = useState<Record<string, string>>({});

  const loadRemotes = useCallback(async () => {
    if (!projectId) {
      setRemotes([]);
      return;
    }
    setLoading(true);
    try {
      const next = await api.listRemotes(jobId, projectId);
      setRemotes(next);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to load remotes.");
    } finally {
      setLoading(false);
    }
  }, [api, jobId, projectId]);

  useEffect(() => {
    void loadRemotes();
  }, [loadRemotes]);

  useEffect(() => {
    setSyncPathByRemote((prev) => {
      const next = { ...prev };
      for (const remote of remotes) {
        if (!next[remote.id]) {
          next[remote.id] = `workspace-sync/${jobId}`;
        }
      }
      return next;
    });
  }, [jobId, remotes]);

  const sync = async (remote: WorkspaceRemote) => {
    if (projectGuard.disabled || !projectId || syncingRemoteId || disconnectingRemoteId) return;
    // Blank = whole drive; the server syncs it into a "<remote label>/"
    // container folder rather than onto the workspace root.
    const subPath = (syncPathByRemote[remote.id] ?? "").trim();
    setSyncingRemoteId(remote.id);
    try {
      const { operationId } = await api.syncWorkspace(jobId, remote.id, "bisync", subPath, projectId);
      let status = await api.getSyncStatus(operationId);
      setStatusByRemote((prev) => ({ ...prev, [remote.id]: status }));
      while (status.status === "running") {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        status = await api.getSyncStatus(operationId);
        setStatusByRemote((prev) => ({ ...prev, [remote.id]: status }));
      }
      if (status.status === "done") {
        toast.success(`Synced ${remote.remoteName}.`);
        onSyncComplete?.();
      } else {
        toast.error(status.error || "Sync failed.");
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Sync failed.");
    } finally {
      setSyncingRemoteId(null);
    }
  };

  const disconnectRemote = async (remote: WorkspaceRemote) => {
    if (projectGuard.disabled || !projectId || syncingRemoteId || disconnectingRemoteId) return;
    const confirmed = window.confirm(`Disconnect ${remote.label || remote.remoteName}?`);
    if (!confirmed) return;
    setDisconnectingRemoteId(remote.id);
    try {
      await api.disconnectRemote(jobId, remote.id, true, projectId);
      setStatusByRemote((prev) => {
        const next = { ...prev };
        delete next[remote.id];
        return next;
      });
      setSyncPathByRemote((prev) => {
        const next = { ...prev };
        delete next[remote.id];
        return next;
      });
      toast.success(`Disconnected ${remote.label || remote.remoteName}.`);
      await loadRemotes();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to disconnect remote.");
    } finally {
      setDisconnectingRemoteId(null);
    }
  };

  const orderedRemotes = useMemo(
    () => [...remotes].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [remotes],
  );

  return (
    <div className="rounded-xl border border-border bg-card p-3 space-y-2">
      <div className="flex items-center gap-2">
        <Cloud className="h-4 w-4 text-muted-foreground" />
        <span className="text-xs font-medium text-foreground">Connected storage</span>
        <Button type="button" size="sm" variant="ghost" className="ml-auto h-7" onClick={() => void loadRemotes()}>
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </div>

      {orderedRemotes.length === 0 ? (
        <div className="text-xs text-muted-foreground">No connected remotes.</div>
      ) : (
        <div className="space-y-2">
          {orderedRemotes.map((remote) => (
            <div key={remote.id} className="flex flex-wrap items-center gap-2 rounded border border-border bg-background px-2 py-1.5">
              <span className="text-xs font-medium text-foreground truncate max-w-[220px]">{remote.label || remote.remoteName}</span>
              <Badge variant="secondary" className="text-[11px]">{providerLabel(remote.provider)}</Badge>
              <input
                className="h-7 min-w-[180px] rounded border border-border bg-background px-2 text-[12px] text-foreground"
                placeholder={`folder path — blank = whole drive into "${remote.label || providerLabel(remote.provider)}/"`}
                value={syncPathByRemote[remote.id] ?? ""}
                disabled={projectGuard.disabled}
                onChange={(event) =>
                  setSyncPathByRemote((prev) => ({ ...prev, [remote.id]: event.target.value }))
                }
              />
              <span className="text-[11px] text-muted-foreground">Last sync: {formatLastSync(statusByRemote[remote.id])}</span>
              <ProjectActionGuardTooltip reason={projectGuard.reason}>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="ml-auto h-7"
                  disabled={projectGuard.disabled || Boolean(syncingRemoteId) || Boolean(disconnectingRemoteId)}
                  onClick={() => void sync(remote)}
                >
                  {syncingRemoteId === remote.id ? "Syncing..." : "Sync"}
                </Button>
              </ProjectActionGuardTooltip>
              <ProjectActionGuardTooltip reason={projectGuard.reason}>
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  className="h-7"
                  disabled={projectGuard.disabled || Boolean(syncingRemoteId) || Boolean(disconnectingRemoteId)}
                  onClick={() => void disconnectRemote(remote)}
                >
                  {disconnectingRemoteId === remote.id ? "Disconnecting..." : "Disconnect"}
                </Button>
              </ProjectActionGuardTooltip>
            </div>
          ))}
        </div>
      )}

      <ConnectStorageButton jobId={jobId} onConnected={() => void loadRemotes()} />
    </div>
  );
}
