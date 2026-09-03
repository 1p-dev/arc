import { useEffect, useMemo, useState, type Ref } from "react";
import { createPortal } from "react-dom";
import { Cloud, Database, Loader2, Server, TerminalSquare, X } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import type {
  FormProvider,
  OAuthProvider,
  ProviderFormField,
  StorageProvider,
  WorkspaceProviderStatus,
  WorkspaceRemote,
} from "@/gateway/jobsApi";
import { useJobsApi } from "@/gateway/jobsApi";
import { useOAuthConnect } from "@/hooks/useOAuthConnect";
import { providerLabel } from "@/components/workspace/cloudMountPaths";
import FormConnectModal from "@/components/workspace/FormConnectModal";
import { useProject } from "@/contexts/ProjectContext";
import { cn } from "@/lib/utils";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";
import { useProjectActionGuard } from "@/hooks/useProjectActionGuard";

interface ConnectStorageButtonProps {
  /** Legacy: tie the remote to a specific job. */
  jobId?: string;
  onConnected?: () => void;
  /**
   * Called with the freshly connected remote so the host page can continue the
   * flow (e.g. open the cloud-folder chooser). Connecting only authorises the
   * account -- it never attaches folders by itself.
   */
  onRemoteConnected?: (remote: WorkspaceRemote) => void;
  className?: string;
  buttonRef?: Ref<HTMLButtonElement>;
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

function OneDriveGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-label="OneDrive" fill="#0078d4">
      <path d="M19.35 10.04A7.49 7.49 0 0 0 12 4C9.11 4 6.6 5.64 5.35 8.04A5.994 5.994 0 0 0 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96z" />
    </svg>
  );
}

function BoxGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-label="Box">
      <rect x="1" y="1" width="22" height="22" rx="5" fill="#0061d5" />
      <text x="12" y="16" textAnchor="middle" fontSize="9" fontWeight="700" fill="#ffffff" fontFamily="ui-sans-serif, system-ui, sans-serif">box</text>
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

// Form providers have no brand mark — neutral lucide glyphs instead.
function WebdavGlyph({ className }: { className?: string }) {
  return <Server className={`text-muted-foreground ${className ?? ""}`} aria-label="WebDAV" />;
}

function S3Glyph({ className }: { className?: string }) {
  return <Database className={`text-muted-foreground ${className ?? ""}`} aria-label="S3 storage" />;
}

function SftpGlyph({ className }: { className?: string }) {
  return <TerminalSquare className={`text-muted-foreground ${className ?? ""}`} aria-label="SFTP" />;
}

const PROVIDER_GLYPHS: Record<OAuthProvider, ({ className }: { className?: string }) => JSX.Element> = {
  gdrive: GoogleDriveGlyph,
  dropbox: DropboxGlyph,
  onedrive: OneDriveGlyph,
  box: BoxGlyph,
};

const FORM_PROVIDER_GLYPHS: Record<FormProvider, ({ className }: { className?: string }) => JSX.Element> = {
  webdav: WebdavGlyph,
  s3: S3Glyph,
  sftp: SftpGlyph,
};

const OAUTH_PROVIDER_IDS: OAuthProvider[] = ["gdrive", "dropbox", "onedrive", "box"];

const FORM_PROVIDER_IDS: FormProvider[] = ["webdav", "s3", "sftp"];

function isFormProvider(id: StorageProvider | "github"): id is FormProvider {
  return (FORM_PROVIDER_IDS as string[]).includes(id);
}

const SERVICES: Array<{
  id: StorageProvider | "github";
  kind: "oauth" | "form" | "github";
  label: string;
  description?: string;
  glyph: ({ className }: { className?: string }) => JSX.Element;
  available: boolean;
}> = [
  ...OAUTH_PROVIDER_IDS.map((id) => ({
    id,
    kind: "oauth" as const,
    label: `Connect to ${providerLabel(id)}`,
    description: id === "gdrive" ? "Drive read/write access for folder sync" : undefined,
    glyph: PROVIDER_GLYPHS[id],
    available: true,
  })),
  ...FORM_PROVIDER_IDS.map((id) => ({
    id,
    kind: "form" as const,
    label: `Connect to ${providerLabel(id)}`,
    glyph: FORM_PROVIDER_GLYPHS[id],
    available: true,
  })),
  { id: "github" as const, kind: "github" as const, label: "Connect to GitHub", glyph: GitHubGlyph, available: false },
];

// ---------------------------------------------------------------------------
// Service-picker modal — the Figma "SELECT SERVICE TO CONNECT" frame.
// ---------------------------------------------------------------------------

function ServicePickerModal({
  connecting,
  configured,
  formSupported,
  onClose,
  onSelect,
}: {
  connecting: OAuthProvider | null;
  /** OAuth: provider id → credentials configured on this instance; null = unknown (fail open). */
  configured: Record<string, boolean> | null;
  /** Form providers: id → the gateway listed it; null = the fetch failed (fail open). */
  formSupported: Record<string, boolean> | null;
  onClose: () => void;
  onSelect: (provider: StorageProvider | "github") => void;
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
        className="bg-card rounded-lg border border-border shadow-2xl p-6 w-[640px] max-w-[92vw] relative"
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
            const isForm = service.kind === "form";
            const isConfigured = isForm || service.id === "github" || service.id === "gdrive" || (configured?.[service.id] ?? true);
            // A form provider needs a gateway that lists it (older gateways
            // lack workspace.remote.connectForm). Fail open when unknown.
            const isSupported = !isForm || (formSupported?.[service.id] ?? true);
            const selectable = service.available && isConfigured && isSupported;
            const Icon = service.glyph;
            return (
              <button
                key={service.id}
                type="button"
                onClick={() => selectable && !connecting && onSelect(service.id)}
                disabled={!selectable || Boolean(connecting)}
                className={`group flex flex-col items-center justify-center gap-3 p-6 rounded-lg border-2 border-border bg-card transition-all
                  ${selectable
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
                  {service.description && (
                    <div className="text-[11px] text-muted-foreground mt-1">
                      {service.description}
                    </div>
                  )}
                  {!service.available && (
                    <div className="text-[11px] text-muted-foreground mt-1">Coming soon</div>
                  )}
                  {service.available && !isConfigured && (
                    <div className="text-[11px] text-muted-foreground mt-1">Not set up on this server</div>
                  )}
                  {service.available && !isSupported && (
                    <div className="text-[11px] text-muted-foreground mt-1">Needs a runtime update</div>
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

function GoogleDriveAccountModal({
  accounts,
  connecting,
  onClose,
  onSelect,
}: {
  accounts: Array<{ connectionId: string; accountEmail?: string }>;
  connecting: boolean;
  onClose: () => void;
  onSelect: (connectionId: string) => void;
}) {
  return createPortal(
    <div className="fixed inset-0 z-[210] flex items-center justify-center bg-foreground/40 backdrop-blur-sm" onClick={onClose}>
      <div
        className="bg-card rounded-lg border border-border shadow-2xl p-6 w-[440px] max-w-[92vw] relative"
        onClick={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          disabled={connecting}
          className="absolute top-4 right-4 inline-flex items-center justify-center w-9 h-9 rounded-full text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
          aria-label="Close"
        >
          <X className="w-4 h-4" />
        </button>
        <h2 className="text-[15px] font-bold tracking-wider uppercase text-foreground mb-2">
          Choose Google account
        </h2>
        <p className="text-sm text-muted-foreground mb-5">
          Select the Google Workspace account to use for this project.
        </p>
        <div className="space-y-2">
          {accounts.map((account, index) => (
            <button
              key={account.connectionId}
              type="button"
              disabled={connecting}
              onClick={() => onSelect(account.connectionId)}
              className="w-full flex items-center gap-3 rounded-lg border border-border px-4 py-3 text-left hover:border-brand-icon hover:bg-brand-icon/5 disabled:opacity-60"
            >
              {connecting ? <Loader2 className="h-5 w-5 animate-spin" /> : <GoogleDriveGlyph className="h-7 w-7" />}
              <span className="font-medium text-foreground">
                {account.accountEmail || `Google Workspace account ${index + 1}`}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// Main button — the trigger that opens the service-picker modal.
// ---------------------------------------------------------------------------

export default function ConnectStorageButton({ jobId, onConnected, onRemoteConnected, className, buttonRef }: ConnectStorageButtonProps) {
  const api = useJobsApi();
  const { connect } = useOAuthConnect();
  const navigate = useNavigate();
  const { enabled: projectsEnabled, lastProjectId, requireProjectId } = useProject();
  const projectGuard = useProjectActionGuard();
  const projectId = projectsEnabled ? requireProjectId() : lastProjectId;
  const [open, setOpen] = useState(false);
  const [connecting, setConnecting] = useState<OAuthProvider | null>(null);
  const [providers, setProviders] = useState<WorkspaceProviderStatus[] | null>(null);
  const [formModal, setFormModal] = useState<{ provider: FormProvider; fields: ProviderFormField[] } | null>(null);
  const [driveAccounts, setDriveAccounts] = useState<Array<{ connectionId: string; accountEmail?: string }> | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.listWorkspaceProviders()
      .then((list) => {
        if (!cancelled) setProviders(list);
      })
      .catch(() => {
        /* fail open: leave null so every provider stays clickable */
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  // OAuth gating (entries without kind are from older, oauth-only gateways).
  const configured = useMemo(
    () =>
      providers
        ? Object.fromEntries(providers.filter((p) => p.kind !== "form").map((p) => [p.provider, p.configured]))
        : null,
    [providers],
  );

  // Form-provider gating: listed by the gateway at all (kind "form")?
  const formSupported = useMemo(
    () =>
      providers
        ? Object.fromEntries(FORM_PROVIDER_IDS.map((id) => [id, providers.some((p) => p.provider === id && p.kind === "form")]))
        : null,
    [providers],
  );

  const connectGoogleDrive = async (connectionId?: string) => {
    if (projectGuard.disabled || !projectId) return;
    setConnecting("gdrive");
    try {
      const result = await api.connectGoogleDrive({
        projectId,
        ...(connectionId ? { connectionId } : {}),
      });
      if (result.status === "choose_account") {
        setDriveAccounts(result.accounts);
        return;
      }
      if (result.status === "setup_required") {
        setDriveAccounts(null);
        setOpen(false);
        navigate(`/chat/${result.sessionKey.split(":").join("/")}`);
        return;
      }
      if (result.status === "error") {
        toast.error(result.message);
        return;
      }
      toast.success("Connected Google Drive.");
      setDriveAccounts(null);
      setOpen(false);
      onRemoteConnected?.(result.remote);
      onConnected?.();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Connection failed.");
    } finally {
      setConnecting(null);
    }
  };

  const onSelectProvider = async (id: StorageProvider | "github") => {
    if (projectGuard.disabled || !projectId) return;
    if (id === "github") {
      toast.info("GitHub storage coming soon.");
      return;
    }
    if (connecting) return;
    if (id === "gdrive") {
      await connectGoogleDrive();
      return;
    }
    if (isFormProvider(id)) {
      let entry = providers?.find((p) => p.provider === id && p.kind === "form");
      if (!entry && providers === null) {
        // Fail-open path: the initial providers fetch failed. Retry once —
        // the credential form is rendered from the gateway's field payload.
        try {
          const list = await api.listWorkspaceProviders();
          setProviders(list);
          entry = list.find((p) => p.provider === id && p.kind === "form");
        } catch {
          /* handled below */
        }
      }
      if (!entry?.fields?.length) {
        toast.error(`${providerLabel(id)} needs a runtime update.`);
        return;
      }
      setFormModal({ provider: id, fields: entry.fields });
      return;
    }
    setConnecting(id);
    try {
      const result = await connect(id, jobId);
      if (result.status === "complete") {
        toast.success(`Connected ${providerLabel(id)}.`);
        setOpen(false);
        onConnected?.();
        if (onRemoteConnected && result.remoteName) {
          try {
            const remotes = await api.listRemotes(undefined, projectId);
            const remote = remotes.find((r) => r.remoteName === result.remoteName);
            if (remote) onRemoteConnected(remote);
          } catch {
            /* remote lookup is best-effort; the host page reloads remotes anyway */
          }
        }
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

  return (
    <>
      <ProjectActionGuardTooltip reason={projectGuard.reason}>
        <button
          ref={buttonRef}
          type="button"
          onClick={() => setOpen(true)}
          className={cn(
            "inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-primary text-primary-foreground font-semibold text-sm hover:bg-primary/90 transition-colors shadow-sm disabled:cursor-not-allowed disabled:opacity-50",
            className,
          )}
          disabled={Boolean(connecting) || projectGuard.disabled}
        >
          {connecting ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Cloud className="h-4 w-4" aria-hidden="true" />}
          {connecting ? "Waiting for authorisation..." : "Connect storage"}
        </button>
      </ProjectActionGuardTooltip>
      {open && !projectGuard.disabled && (
        <ServicePickerModal
          connecting={connecting}
          configured={configured}
          formSupported={formSupported}
          // While the credential form is open on top, Escape/overlay events
          // must not also close the picker underneath it.
          onClose={() => !connecting && !formModal && !driveAccounts && setOpen(false)}
          onSelect={onSelectProvider}
        />
      )}
      {formModal && !projectGuard.disabled && (
        <FormConnectModal
          provider={formModal.provider}
          fields={formModal.fields}
          jobId={jobId}
          onClose={() => setFormModal(null)}
          onConnected={(remote) => {
            toast.success(`Connected ${providerLabel(remote.provider)}.`);
            onRemoteConnected?.(remote);
            onConnected?.();
            setFormModal(null);
            setOpen(false);
          }}
        />
      )}
      {driveAccounts && !projectGuard.disabled && (
        <GoogleDriveAccountModal
          accounts={driveAccounts}
          connecting={connecting === "gdrive"}
          onClose={() => !connecting && setDriveAccounts(null)}
          onSelect={(connectionId) => void connectGoogleDrive(connectionId)}
        />
      )}
    </>
  );
}
