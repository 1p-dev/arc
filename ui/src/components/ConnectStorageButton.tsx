import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Cloud, Loader2, X } from "lucide-react";
import { toast } from "sonner";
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

// ---------------------------------------------------------------------------
// Brand glyphs — inline SVGs so we don't need to bundle external logo files.
// Sized to fit a 56px round container; colors match each service's brand.
// ---------------------------------------------------------------------------

function GoogleDriveGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 87.3 78" className={className} aria-label="Google Drive">
      <path d="M6.6 66.85l3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3L27.5 53H0c0 1.55.4 3.1 1.2 4.5z" fill="#0066da" />
      <path d="M43.65 25L29.9 1.2c-1.35.8-2.5 1.9-3.3 3.3L1.2 48.4C.4 49.8 0 51.35 0 52.9h27.5z" fill="#00ac47" />
      <path d="M73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5H59.7l5.85 11.5z" fill="#ea4335" />
      <path d="M43.65 25L57.4 1.2C56.05.4 54.5 0 52.9 0H34.4c-1.6 0-3.15.45-4.5 1.2z" fill="#00832d" />
      <path d="M59.7 53H27.5L13.75 76.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z" fill="#2684fc" />
      <path d="M73.4 26.5L60.75 4.5c-.8-1.4-1.95-2.5-3.3-3.3L43.65 25l16.05 28h27.45c0-1.55-.4-3.1-1.2-4.5z" fill="#ffba00" />
    </svg>
  );
}

function DropboxGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-label="Dropbox" fill="#0061ff">
      <path d="M8 2L0 7l8 5 8-5-8-5zm16 0L16 7l8 5 8-5-8-5zM0 17l8 5 8-5-8-5-8 5zm24-5l-8 5 8 5 8-5-8-5zM8 24l8 5 8-5-8-5-8 5z" />
    </svg>
  );
}

function GitHubGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-label="GitHub" fill="#1f2328">
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.4 3-.405 1.02.005 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}

const SERVICES: Array<{
  id: OAuthProvider | "github";
  label: string;
  glyph: ({ className }: { className?: string }) => JSX.Element;
  available: boolean;
}> = [
  { id: "gdrive", label: "Connect to Drive", glyph: GoogleDriveGlyph, available: true },
  { id: "dropbox", label: "Connect to Dropbox", glyph: DropboxGlyph, available: true },
  { id: "github", label: "Connect to GitHub", glyph: GitHubGlyph, available: false },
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
    <div className="rounded-2xl border border-border bg-card p-4 space-y-3 mt-2">
      <div className="text-sm font-semibold text-foreground">
        {providerName} connected — add a folder to this workspace
      </div>

      <div className="space-y-2">
        <div>
          <label className="text-xs text-muted-foreground">Cloud folder path</label>
          <input
            className="mt-1 w-full h-9 rounded-full border border-border bg-background px-4 text-sm text-foreground"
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
            className="mt-1 w-full h-9 rounded-full border border-border bg-background px-4 text-sm text-foreground"
          >
            <option value="bisync">Two-way (bisync)</option>
            <option value="pull">Download only (cloud → workspace)</option>
            <option value="push">Upload only (workspace → cloud)</option>
          </select>
        </div>

        <div>
          <label className="text-xs text-muted-foreground">Label (optional)</label>
          <input
            className="mt-1 w-full h-9 rounded-full border border-border bg-background px-4 text-sm text-foreground"
            placeholder="e.g. Documents"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
        </div>
      </div>

      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => void save()}
          disabled={saving}
          className="inline-flex items-center gap-2 px-5 py-2 rounded-full bg-primary text-primary-foreground font-semibold text-sm hover:bg-primary/90 transition-colors disabled:opacity-50"
        >
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
          Add folder
        </button>
        <button
          type="button"
          onClick={onSkip}
          disabled={saving}
          className="inline-flex items-center gap-2 px-5 py-2 rounded-full text-muted-foreground hover:bg-muted hover:text-foreground transition-colors text-sm font-semibold disabled:opacity-50"
        >
          Skip for now
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Service-picker modal — the Figma "SELECT SERVICE TO CONNECT" frame.
// ---------------------------------------------------------------------------

function ServicePickerModal({
  connecting,
  onClose,
  onSelect,
}: {
  connecting: OAuthProvider | null;
  onClose: () => void;
  onSelect: (provider: OAuthProvider | "github") => void;
}) {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", handler);
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", handler);
      document.body.style.overflow = "";
    };
  }, [onClose]);

  return createPortal(
    <div className="fixed inset-0 z-[200] flex items-center justify-center bg-foreground/40 backdrop-blur-sm animate-in fade-in duration-150" onClick={onClose}>
      <div
        className="bg-card rounded-2xl border border-border shadow-2xl p-6 w-[640px] max-w-[92vw] relative"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute top-4 right-4 inline-flex items-center justify-center w-9 h-9 rounded-full text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
          aria-label="Close"
        >
          <X className="w-4 h-4" />
        </button>
        <h2 className="text-[15px] font-bold tracking-wider uppercase text-foreground mb-6">
          Select service to connect
        </h2>
        <div className="grid grid-cols-3 gap-4">
          {SERVICES.map((service) => {
            const isConnecting = connecting === service.id;
            const Icon = service.glyph;
            return (
              <button
                key={service.id}
                type="button"
                onClick={() => service.available && !connecting && onSelect(service.id)}
                disabled={!service.available || Boolean(connecting)}
                className={`group flex flex-col items-center justify-center gap-3 p-6 rounded-2xl border-2 border-border bg-card transition-all
                  ${service.available
                    ? "hover:border-brand-icon hover:bg-brand-icon/5 hover:-translate-y-0.5 hover:shadow-[0_8px_24px_-6px_hsl(var(--brand-icon)/0.3)] cursor-pointer"
                    : "opacity-60 cursor-not-allowed"}
                  ${isConnecting ? "border-brand-icon bg-brand-icon/5" : ""}
                `}
              >
                <div className="w-14 h-14 flex items-center justify-center">
                  {isConnecting ? (
                    <Loader2 className="w-8 h-8 text-brand-icon animate-spin" />
                  ) : (
                    <Icon className="w-10 h-10" />
                  )}
                </div>
                <div className="text-center">
                  <div className="text-[14px] font-semibold text-foreground">
                    {service.label}
                  </div>
                  {!service.available && (
                    <div className="text-[11px] text-muted-foreground mt-1">Coming soon</div>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// Main button — the trigger that opens the service-picker modal.
// ---------------------------------------------------------------------------

export default function ConnectStorageButton({ jobId, workspaceId, onConnected, className }: ConnectStorageButtonProps) {
  const api = useJobsApi();
  const { connect } = useOAuthConnect();
  const [open, setOpen] = useState(false);
  const [connecting, setConnecting] = useState<OAuthProvider | null>(null);
  const [pendingMount, setPendingMount] = useState<{ provider: OAuthProvider; remoteId: string } | null>(null);

  const onSelectProvider = async (id: OAuthProvider | "github") => {
    if (id === "github") {
      toast.info("GitHub storage coming soon.");
      return;
    }
    if (connecting) return;
    setConnecting(id);
    try {
      const result = await connect(id, jobId);
      if (result.status === "complete") {
        const providerName = id === "gdrive" ? "Google Drive" : "Dropbox";
        if (workspaceId && result.remoteName) {
          try {
            const remotes = await api.listRemotes();
            const remote = remotes.find((r) => r.remoteName === result.remoteName);
            if (remote) {
              setPendingMount({ provider: id, remoteId: remote.id });
              setOpen(false);
              return;
            }
          } catch {
            /* fall through */
          }
        }
        toast.success(`Connected ${providerName}.`);
        setOpen(false);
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
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-primary text-primary-foreground font-semibold text-sm hover:bg-primary/90 transition-colors shadow-sm disabled:opacity-50 ${className ?? ""}`}
        disabled={Boolean(connecting)}
      >
        {connecting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Cloud className="h-4 w-4" />}
        {connecting ? "Waiting for authorisation..." : "Connect storage"}
      </button>
      {open && (
        <ServicePickerModal
          connecting={connecting}
          onClose={() => !connecting && setOpen(false)}
          onSelect={onSelectProvider}
        />
      )}
    </>
  );
}
