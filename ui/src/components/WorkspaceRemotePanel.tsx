import { useCallback, useEffect, useMemo, useState } from "react";
import { Cloud, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { useJobsApi, type WorkspaceRemote, type WorkspaceSyncStatus } from "@/gateway/jobsApi";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import ConnectStorageButton from "@/components/ConnectStorageButton";
import { providerLabel } from "@/components/workspace/cloudMountPaths";
import { useProject } from "@/contexts/ProjectContext";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";
import { useProjectActionGuard } from "@/hooks/useProjectActionGuard";

interface WorkspaceRemotePanelProps {
  jobId: string;
}

function formatTime(value?: string): string {
  if (!value) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

export default function WorkspaceRemotePanel({ jobId }: WorkspaceRemotePanelProps) {
  const api = useJobsApi();
  const { enabled: projectsEnabled, lastProjectId, requireProjectId } = useProject();
  const projectGuard = useProjectActionGuard();
  const projectId = projectsEnabled ? requireProjectId() : lastProjectId;
  const [remotes, setRemotes] = useState<WorkspaceRemote[]>([]);
  const [loading, setLoading] = useState(false);
  const [syncingRemoteId, setSyncingRemoteId] = useState<string | null>(null);
  const [disconnectingRemoteId, setDisconnectingRemoteId] = useState<string | null>(null);
  const [lastStatusByRemote, setLastStatusByRemote] = useState<Record<string, WorkspaceSyncStatus | undefined>>({});
  const [syncPathByRemote, setSyncPathByRemote] = useState<Record<string, string>>({});

  const loadRemotes = useCallback(async () => {
    if (!projectId) {
      setRemotes([]);
      return;
    }
    setLoading(true);
    try {
      const items = await api.listRemotes(jobId, projectId);
      setRemotes(items);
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

  const syncRemote = async (remote: WorkspaceRemote) => {
    if (projectGuard.disabled || !projectId || syncingRemoteId || disconnectingRemoteId) return;
    // Blank = whole drive; the server syncs it into a "<remote label>/"
    // container folder rather than onto the workspace root.
    const subPath = (syncPathByRemote[remote.id] ?? "").trim();
    setSyncingRemoteId(remote.id);
    try {
      const { operationId } = await api.syncWorkspace(jobId, remote.id, "bisync", subPath, projectId);
      let status = await api.getSyncStatus(operationId);
      while (status.status === "running") {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        status = await api.getSyncStatus(operationId);
      }
      setLastStatusByRemote((prev) => ({ ...prev, [remote.id]: status }));
      if (status.status === "done") {
        toast.success(`Synced ${remote.remoteName}.`);
      } else {
        toast.error(status.error || `Sync failed for ${remote.remoteName}.`);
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
      setLastStatusByRemote((prev) => {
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

  const ordered = useMemo(
    () => [...remotes].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [remotes],
  );

  return (
    <div className="rounded-lg border border-border bg-card p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Cloud className="h-4 w-4 text-muted-foreground" />
        <h3 className="text-sm font-semibold text-foreground">Connected Storage</h3>
        <Button type="button" size="sm" variant="ghost" className="ml-auto h-7" onClick={() => void loadRemotes()}>
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </div>

      {ordered.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border px-3 py-4 text-xs text-muted-foreground">
          No remote storage connected for this job yet.
        </div>
      ) : (
        <div className="space-y-2">
          {ordered.map((remote) => {
            const last = lastStatusByRemote[remote.id];
            return (
              <div key={remote.id} className="rounded-xl border border-border bg-background px-3 py-2">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium text-foreground truncate">{remote.label || remote.remoteName}</span>
                  <Badge variant="secondary" className="text-[11px]">{providerLabel(remote.provider)}</Badge>
                  <input
                    className="ml-auto h-7 min-w-[220px] rounded border border-border bg-background px-2 text-xs text-foreground"
                    placeholder={`Folder path — blank syncs the whole drive into "${remote.label || providerLabel(remote.provider)}/"`}
                    value={syncPathByRemote[remote.id] ?? ""}
                    disabled={projectGuard.disabled}
                    onChange={(event) =>
                      setSyncPathByRemote((prev) => ({ ...prev, [remote.id]: event.target.value }))
                    }
                  />
                  <ProjectActionGuardTooltip reason={projectGuard.reason}>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7"
                      disabled={projectGuard.disabled || Boolean(syncingRemoteId) || Boolean(disconnectingRemoteId)}
                      onClick={() => void syncRemote(remote)}
                    >
                      {syncingRemoteId === remote.id ? "Syncing..." : "Sync now"}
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
                <div className="mt-1 text-xs text-muted-foreground">
                  Last sync: {last ? formatTime(last.completedAt || last.startedAt) : "Never"}
                  {last?.status === "failed" ? ` - ${last.error || "Failed"}` : ""}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="pt-1">
        <ConnectStorageButton jobId={jobId} onConnected={() => void loadRemotes()} />
      </div>
    </div>
  );
}
