import { useState } from "react";
import { Cloud, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { OAuthProvider, WorkspaceSyncDirection } from "@/gateway/jobsApi";
import { useJobsApi } from "@/gateway/jobsApi";
import { useOAuthConnect } from "@/hooks/useOAuthConnect";

interface ConnectStorageButtonProps {
  /** Legacy: tie the remote to a specific job. */
  jobId?: string;
  /** If provided, prompt for a cloud folder path and create a mount point on this workspace. */
  workspaceId?: string;
  onConnected?: () => void;
  className?: string;
}

const PROVIDERS: Array<{ id: OAuthProvider; label: string }> = [
  { id: "gdrive", label: "Google Drive" },
  { id: "dropbox", label: "Dropbox" },
];

// ---------------------------------------------------------------------------
// Inline path-capture form shown after OAuth completes
// ---------------------------------------------------------------------------

interface MountSetupProps {
  provider: OAuthProvider;
  remoteId: string;
  workspaceId: string;
  onDone: () => void;
  onSkip: () => void;
}

function MountSetupForm({ provider, remoteId, workspaceId, onDone, onSkip }: MountSetupProps) {
  const api = useJobsApi();
  const [remotePath, setRemotePath] = useState("");
  const [direction, setDirection] = useState<WorkspaceSyncDirection>("bisync");
  const [label, setLabel] = useState("");
  const [saving, setSaving] = useState(false);

  const save = async () => {
    const path = remotePath.trim();
    if (!path) { toast.error("Enter a cloud folder path (or skip to add it later)."); return; }
    setSaving(true);
    try {
      await api.addMountPoint({ workspaceId, remoteId, remotePath: path, direction, label: label.trim() || undefined });
      toast.success("Cloud folder added to workspace.");
      onDone();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to add folder.");
    } finally {
      setSaving(false);
    }
  };

  const providerName = provider === "gdrive" ? "Google Drive" : "Dropbox";

  return (
    <div className="rounded-lg border border-border bg-card p-4 space-y-3 mt-2">
      <div className="text-sm font-medium text-foreground">
        {providerName} connected -- add a folder to this workspace
      </div>

      <div className="space-y-2">
        <div>
          <label className="text-xs text-muted-foreground">Cloud folder path</label>
          <input
            className="mt-1 w-full h-8 rounded-md border border-border bg-background px-2 text-sm text-foreground"
            placeholder="e.g. clients/acme or work/documents"
            value={remotePath}
            onChange={(e) => setRemotePath(e.target.value)}
            autoFocus
            onKeyDown={(e) => { if (e.key === "Enter") void save(); }}
          />
          <div className="mt-1 text-[12px] text-muted-foreground">
            Path inside {providerName}. Leave blank to use the root folder (skip instead).
          </div>
        </div>

        <div>
          <label className="text-xs text-muted-foreground">Sync direction</label>
          <select
            value={direction}
            onChange={(e) => setDirection(e.target.value as WorkspaceSyncDirection)}
            className="mt-1 w-full h-8 rounded-md border border-border bg-background px-2 text-sm text-foreground"
          >
            <option value="bisync">Two-way (bisync)</option>
            <option value="pull">Download only (cloud → workspace)</option>
            <option value="push">Upload only (workspace → cloud)</option>
          </select>
        </div>

        <div>
          <label className="text-xs text-muted-foreground">Label (optional)</label>
          <input
            className="mt-1 w-full h-8 rounded-md border border-border bg-background px-2 text-sm text-foreground"
            placeholder="e.g. Documents"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
        </div>
      </div>

      <div className="flex gap-2">
        <Button type="button" size="sm" onClick={() => void save()} disabled={saving}>
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
          Add folder
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onSkip} disabled={saving}>
          Skip for now
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main button
// ---------------------------------------------------------------------------

export default function ConnectStorageButton({ jobId, workspaceId, onConnected, className }: ConnectStorageButtonProps) {
  const api = useJobsApi();
  const { connect } = useOAuthConnect();
  const [connecting, setConnecting] = useState<OAuthProvider | null>(null);
  const [pendingMount, setPendingMount] = useState<{ provider: OAuthProvider; remoteId: string } | null>(null);

  const onSelectProvider = async (provider: OAuthProvider) => {
    if (connecting) return;
    setConnecting(provider);
    try {
      const result = await connect(provider, jobId);
      if (result.status === "complete") {
        const providerName = provider === "gdrive" ? "Google Drive" : "Dropbox";
        if (workspaceId && result.remoteName) {
          // Look up the remoteId from the remoteName
          try {
            const remotes = await api.listRemotes();
            const remote = remotes.find((r) => r.remoteName === result.remoteName);
            if (remote) {
              setPendingMount({ provider, remoteId: remote.id });
              return; // Don't call onConnected yet -- wait for mount setup
            }
          } catch {
            // Fall through to plain success
          }
        }
        toast.success(`Connected ${providerName}.`);
        onConnected?.();
        return;
      }
      if (result.status === "timeout") {
        toast.error("Connection timed out. Please try again.");
        return;
      }
      toast.error(result.error || "Connection failed.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Connection failed.");
    } finally {
      setConnecting(null);
    }
  };

  if (pendingMount) {
    return (
      <MountSetupForm
        provider={pendingMount.provider}
        remoteId={pendingMount.remoteId}
        workspaceId={workspaceId!}
        onDone={() => { setPendingMount(null); onConnected?.(); }}
        onSkip={() => { setPendingMount(null); onConnected?.(); }}
      />
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="sm" variant="outline" disabled={Boolean(connecting)} className={className}>
          {connecting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Cloud className="h-4 w-4" />}
          {connecting ? "Waiting for authorisation..." : "Connect storage"}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {PROVIDERS.map((provider) => (
          <DropdownMenuItem
            key={provider.id}
            onSelect={(event) => {
              event.preventDefault();
              void onSelectProvider(provider.id);
            }}
          >
            {provider.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
