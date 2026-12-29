import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Cloud, Folder, FolderPlus, Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  useJobsApi,
  type WorkspaceMountPoint,
  type WorkspaceRemote,
  type WorkspaceSyncDirection,
} from "@/gateway/jobsApi";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { providerLabel } from "@/components/workspace/cloudMountPaths";
import { useProject } from "@/contexts/ProjectContext";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";
import { useProjectActionGuard } from "@/hooks/useProjectActionGuard";
import { MissingFileOr } from "@/components/MissingFileNotice";

interface CloudFolderModalProps {
  open: boolean;
  workspaceId: string;
  localPath: string; // the directory path inside the workspace
  remotes: WorkspaceRemote[];
  existingMount: WorkspaceMountPoint | null;
  onClose: () => void;
  onChanged: () => void; // refresh parent after add/remove
}

// ---------------------------------------------------------------------------
// Cloud folder picker
// ---------------------------------------------------------------------------

interface CloudPickerProps {
  remoteId: string;
  selected: string;
  onNavigate: (path: string) => void;
}

function CloudPicker({ remoteId, selected, onNavigate }: CloudPickerProps) {
  const api = useJobsApi();
  const { enabled: projectsEnabled, lastProjectId, requireProjectId } = useProject();
  const createProjectGuard = useProjectActionGuard("create");
  const projectId = projectsEnabled ? requireProjectId() : lastProjectId;
  const [browsePath, setBrowsePath] = useState(selected);
  const [entries, setEntries] = useState<Array<{ name: string; path: string }> | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const newFolderInputRef = useRef<HTMLInputElement | null>(null);
  // Remote listings can be slow; only the latest request may write state, or a
  // stale parent listing can overwrite the folder the user just navigated to.
  const loadSeq = useRef(0);

  // Jump back to the drive root when the remote changes. Selection changes
  // must NOT move the browse position -- selecting a just-created folder used
  // to navigate into it, which made it look like the folder had vanished.
  const lastRemoteRef = useRef(remoteId);
  useEffect(() => {
    if (lastRemoteRef.current === remoteId) return;
    lastRemoteRef.current = remoteId;
    setBrowsePath("");
  }, [remoteId]);

  const loadEntries = (path: string) => {
    if (!remoteId || !projectId) { setEntries(null); return; }
    const seq = ++loadSeq.current;
    setLoading(true);
    setError(null);
    api.listRemoteDir(remoteId, path || undefined, projectId)
      .then((res) => { if (seq === loadSeq.current) setEntries(res); })
      .catch((err) => { if (seq === loadSeq.current) setError(err instanceof Error ? err.message : "Failed to list folders."); })
      .finally(() => { if (seq === loadSeq.current) setLoading(false); });
  };

  useEffect(() => {
    loadEntries(browsePath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remoteId, browsePath, projectId]);

  const startCreateFolder = () => {
    if (createProjectGuard.disabled) return;
    setCreatingFolder(true);
    setNewFolderName("");
    setTimeout(() => newFolderInputRef.current?.focus(), 50);
  };

  const commitCreateFolder = async () => {
    if (createProjectGuard.disabled || !projectId) return;
    const name = newFolderName.trim();
    if (!name) { setCreatingFolder(false); return; }
    if (name.includes("/") || name.includes("\\")) { toast.error("Folder name cannot contain slashes."); return; }
    const fullPath = browsePath ? `${browsePath}/${name}` : name;
    try {
      await api.mkdirRemote(remoteId, fullPath, projectId);
      setCreatingFolder(false);
      setNewFolderName("");
      // Select the new folder but stay in the current listing so it remains
      // visible -- jumping inside it made it look like it had disappeared.
      loadEntries(browsePath);
      onNavigate(fullPath);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to create folder.");
    }
  };

  const pathParts = browsePath ? browsePath.split("/").filter(Boolean) : [];

  return (
    <div className="space-y-1">
      {/* Breadcrumb + New Folder button */}
      <div className="flex items-center gap-1">
        <div className="flex flex-wrap flex-1 items-center gap-0.5 font-mono text-xs text-muted-foreground min-h-[20px]">
          <button
            type="button"
            onClick={() => { setBrowsePath(""); onNavigate(""); }}
            className="hover:text-foreground hover:underline cursor-pointer transition-colors"
          >
            /
          </button>
          {pathParts.map((seg, idx) => {
            const segPath = pathParts.slice(0, idx + 1).join("/");
            const isLast = idx === pathParts.length - 1;
            return (
              <span key={segPath} className="flex items-center gap-0.5">
                {isLast ? (
                  <span className="text-foreground font-medium">{seg}</span>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => { setBrowsePath(segPath); onNavigate(segPath); }}
                      className="hover:text-foreground hover:underline cursor-pointer transition-colors"
                    >
                      {seg}
                    </button>
                    <span className="select-none">/</span>
                  </>
                )}
              </span>
            );
          })}
        </div>
        {!creatingFolder && (
          <ProjectActionGuardTooltip reason={createProjectGuard.reason}>
            <button
              type="button"
              onClick={startCreateFolder}
              disabled={createProjectGuard.disabled}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-xl text-xs text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
            >
              <FolderPlus className="h-3.5 w-3.5" aria-hidden="true" />
              New folder
            </button>
          </ProjectActionGuardTooltip>
        )}
      </div>

      {/* Listing */}
      <div className="border-y border-[hsl(var(--divider))] max-h-52 overflow-y-auto">
        {loading && (
          <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            Loading...
          </div>
        )}
        {!loading && error && (
          <MissingFileOr error={error} noun="folder" className="py-6">
            <div className="px-3 py-2 text-xs text-destructive">{error}</div>
          </MissingFileOr>
        )}
        {!loading && !error && entries !== null && (
          <>
            {browsePath && (
              <button
                type="button"
                onClick={() => {
                  const parent = browsePath.split("/").slice(0, -1).join("/");
                  setBrowsePath(parent);
                  onNavigate(parent);
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent transition-colors border-b border-[hsl(var(--divider))] last:border-b-0 cursor-pointer focus-visible:outline-offset-[-2px]"
              >
                <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
                <span>..</span>
              </button>
            )}
            {creatingFolder && (
              <div className="flex items-center gap-2 px-3 py-1.5 border-b border-[hsl(var(--divider))] bg-accent/30">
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
                    if (e.key === "Enter") { e.preventDefault(); void commitCreateFolder(); }
                    if (e.key === "Escape") { setCreatingFolder(false); }
                  }}
                  onBlur={() => { void commitCreateFolder(); }}
                />
              </div>
            )}
            {entries.length === 0 && !creatingFolder && (
              <div className="px-3 py-2 text-xs text-muted-foreground">No sub-folders here.</div>
            )}
            {entries.map((entry) => (
              <button
                key={entry.path}
                type="button"
                onClick={() => { setBrowsePath(entry.path); onNavigate(entry.path); }}
                className={`w-full flex items-center gap-2 px-3 py-1.5 text-xs hover:bg-accent transition-colors border-b border-[hsl(var(--divider))] last:border-b-0 cursor-pointer focus-visible:outline-offset-[-2px] ${
                  selected === entry.path ? "bg-accent text-foreground" : "text-foreground"
                }`}
              >
                <Folder className="h-3.5 w-3.5 shrink-0 text-warning" />
                <span className="truncate">{entry.name}</span>
              </button>
            ))}
          </>
        )}
      </div>

      <div className="text-[12px] text-muted-foreground font-mono">
        {selected || "/ (root)"}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------

export default function CloudFolderModal({
  open,
  workspaceId,
  localPath,
  remotes,
  existingMount,
  onClose,
  onChanged,
}: CloudFolderModalProps) {
  const api = useJobsApi();
  const { enabled: projectsEnabled, lastProjectId, requireProjectId } = useProject();
  const projectGuard = useProjectActionGuard();
  const projectId = projectsEnabled ? requireProjectId() : lastProjectId;
  const [remoteId, setRemoteId] = useState(existingMount?.remoteId ?? remotes[0]?.id ?? "");
  const [remotePath, setRemotePath] = useState(existingMount?.remotePath ?? "");
  const [direction, setDirection] = useState<WorkspaceSyncDirection>(existingMount?.direction ?? "bisync");
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [confirmDetach, setConfirmDetach] = useState(false);

  // Reset when opened for a new path
  useEffect(() => {
    if (open) {
      setRemoteId(existingMount?.remoteId ?? remotes[0]?.id ?? "");
      setRemotePath(existingMount?.remotePath ?? "");
      setDirection(existingMount?.direction ?? "bisync");
      setConfirmDetach(false);
    }
  }, [open, existingMount, remotes]);

  const save = async () => {
    if (projectGuard.disabled || !projectId) return;
    if (!remoteId) { toast.error("Select a remote."); return; }
    setSaving(true);
    try {
      if (existingMount) {
        await api.removeMountPoint(workspaceId, existingMount.id);
      }
      try {
        const added = await api.addMountPoint({
          workspaceId,
          remoteId,
          remotePath,
          localSubPath: localPath || undefined,
          direction,
          projectId,
        });
        added.warnings?.forEach((warning) => toast.warning(warning));
        toast.success("Cloud folder attached.");
        onChanged();
        onClose();
      } catch (err) {
        // The old mount is already removed at this point; restore it so a
        // rejected change (e.g. the nested-share ban) doesn't silently drop
        // the existing share.
        if (existingMount) {
          await api
            .addMountPoint({
              workspaceId,
              remoteId: existingMount.remoteId,
              remotePath: existingMount.remotePath,
              localSubPath: existingMount.localSubPath || undefined,
              direction: existingMount.direction,
              label: existingMount.label,
              projectId,
            })
            .catch(() => {});
          onChanged();
        }
        throw err;
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to attach folder.");
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (projectGuard.disabled || !projectId || !existingMount) return;
    setRemoving(true);
    try {
      await api.removeMountPoint(workspaceId, existingMount.id);
      toast.success("Cloud folder detached.");
      onChanged();
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to detach.");
    } finally {
      setRemoving(false);
      setConfirmDetach(false);
    }
  };

  const busy = saving || removing;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <div className="flex items-center gap-2 min-w-0">
            <Cloud className="h-4 w-4 shrink-0 text-muted-foreground" />
            <DialogTitle className="flex-1 truncate">
              Cloud sync — <span className="font-mono text-sm">/{localPath || ""}</span>
            </DialogTitle>
          </div>
        </DialogHeader>

        {remotes.length === 0 ? (
          <div className="text-sm text-muted-foreground py-4 text-center">
            No cloud remotes connected. Connect one from the top of the Workspaces page.
          </div>
        ) : (
          <div className="space-y-4">
            <div>
              <label className="text-xs text-muted-foreground">Remote</label>
              <select
                value={remoteId}
                onChange={(e) => { setRemoteId(e.target.value); setRemotePath(""); }}
                className="mt-1 w-full h-8 rounded-xl border border-border bg-background px-2 text-sm text-foreground"
                disabled={busy}
              >
                {remotes.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label || r.remoteName} ({providerLabel(r.provider)})
                  </option>
                ))}
              </select>
            </div>

            {remoteId && (
              <div>
                <label className="text-xs text-muted-foreground">Cloud folder</label>
                <div className="mt-1">
                  <CloudPicker
                    remoteId={remoteId}
                    selected={remotePath}
                    onNavigate={setRemotePath}
                  />
                </div>
              </div>
            )}

            <div>
              <label className="text-xs text-muted-foreground">Sync direction</label>
              <select
                value={direction}
                onChange={(e) => setDirection(e.target.value as WorkspaceSyncDirection)}
                className="mt-1 w-full h-8 rounded-xl border border-border bg-background px-2 text-sm text-foreground"
                disabled={busy}
              >
                <option value="bisync">Two-way (bisync)</option>
                <option value="pull">Download only (cloud → workspace)</option>
                <option value="push">Upload only (workspace → cloud)</option>
              </select>
            </div>

            <div className="flex items-center gap-2 pt-1">
              <ProjectActionGuardTooltip reason={projectGuard.reason}>
                <Button type="button" size="sm" onClick={() => void save()} disabled={busy || projectGuard.disabled}>
                  {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
                  {existingMount ? "Update" : "Attach"}
                </Button>
              </ProjectActionGuardTooltip>
              <Button type="button" size="sm" variant="ghost" onClick={onClose} disabled={busy}>
                Cancel
              </Button>
              {existingMount && !confirmDetach && (
                <ProjectActionGuardTooltip reason={projectGuard.reason}>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="ml-auto text-destructive hover:text-destructive"
                    disabled={busy || projectGuard.disabled}
                    onClick={() => setConfirmDetach(true)}
                  >
                    Detach
                  </Button>
                </ProjectActionGuardTooltip>
              )}
              {existingMount && confirmDetach && (
                <div className="ml-auto flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">Detach cloud folder?</span>
                  <ProjectActionGuardTooltip reason={projectGuard.reason}>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="text-destructive hover:text-destructive"
                      disabled={busy || projectGuard.disabled}
                      onClick={() => void remove()}
                    >
                      {removing ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : "Yes, detach"}
                    </Button>
                  </ProjectActionGuardTooltip>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setConfirmDetach(false)}
                  >
                    Cancel
                  </Button>
                </div>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
