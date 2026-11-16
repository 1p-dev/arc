import { useEffect, useMemo, useState, type Ref } from "react";
import { createPortal } from "react-dom";
import { Cloud, Loader2, X } from "lucide-react";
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
import { providerLabel } from "@/components/workspace/cloudMountPaths";
import FormConnectModal from "@/components/workspace/FormConnectModal";
import { GitHubGlyph } from "@/components/workspace/StorageGlyphs";
import { FORM_PROVIDER_GLYPHS, PROVIDER_GLYPHS } from "@/components/workspace/storage-glyphs";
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

const OAUTH_PROVIDER_IDS: OAuthProvider[] = ["gdrive", "dropbox", "onedrive", "box"];

/**
 * What each cloud drive tile says under its name. Google Drive rides the
 * Google Workspace connection; the others sign in through an app the user
 * creates in the provider's console, which the setup chat walks them through.
 */
const OAUTH_PROVIDER_DESCRIPTIONS: Record<OAuthProvider, string> = {
  gdrive: "Drive read/write access for folder sync",
  dropbox: "Folder sync through your own Dropbox app",
  onedrive: "OneDrive and SharePoint, through your own Microsoft app",
  box: "Folder sync through your own Box app",
};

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
    description: OAUTH_PROVIDER_DESCRIPTIONS[id],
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
  formSupported,
  onClose,
  onSelect,
}: {
  connecting: OAuthProvider | null;
  /** Form providers: id → the runtime listed it; null = the fetch failed (fail open). */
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
            // A form provider needs a runtime that lists it (older runtimes
            // lack workspace.remote.connectForm). Fail open when unknown.
            const isSupported = !isForm || (formSupported?.[service.id] ?? true);
            const selectable = service.available && isSupported;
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

function CloudDriveAccountModal({
  provider,
  accounts,
  connecting,
  onClose,
  onSelect,
}: {
  provider: OAuthProvider;
  accounts: Array<{ connectionId: string; accountEmail?: string }>;
  connecting: boolean;
  onClose: () => void;
  onSelect: (connectionId: string) => void;
}) {
  const Glyph = PROVIDER_GLYPHS[provider];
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
          Choose {providerLabel(provider)} account
        </h2>
        <p className="text-sm text-muted-foreground mb-5">
          Select the {providerLabel(provider)} account to use for this project.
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
              {connecting ? <Loader2 className="h-5 w-5 animate-spin" /> : <Glyph className="h-7 w-7" />}
              <span className="font-medium text-foreground">
                {account.accountEmail || `${providerLabel(provider)} account ${index + 1}`}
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
  const navigate = useNavigate();
  const { enabled: projectsEnabled, lastProjectId, requireProjectId } = useProject();
  const projectGuard = useProjectActionGuard();
  const projectId = projectsEnabled ? requireProjectId() : lastProjectId;
  const [open, setOpen] = useState(false);
  const [connecting, setConnecting] = useState<OAuthProvider | null>(null);
  const [providers, setProviders] = useState<WorkspaceProviderStatus[] | null>(null);
  const [formModal, setFormModal] = useState<{ provider: FormProvider; fields: ProviderFormField[] } | null>(null);
  const [driveAccounts, setDriveAccounts] = useState<{
    provider: OAuthProvider;
    accounts: Array<{ connectionId: string; accountEmail?: string }>;
  } | null>(null);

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

  // Form-provider gating: listed by the runtime at all (kind "form")?
  const formSupported = useMemo(
    () =>
      providers
        ? Object.fromEntries(FORM_PROVIDER_IDS.map((id) => [id, providers.some((p) => p.provider === id && p.kind === "form")]))
        : null,
    [providers],
  );

  // Every cloud drive tile: readiness for this project, then the remote, the
  // account choice, or the project's setup chat that walks the user through
  // connecting it.
  const connectCloudDrive = async (provider: OAuthProvider, connectionId?: string) => {
    if (projectGuard.disabled || !projectId) return;
    setConnecting(provider);
    try {
      const result = await api.connectCloudDrive({
        provider,
        projectId,
        ...(connectionId ? { connectionId } : {}),
        onPage: true,
      });
      if (result.status === "connect_on_page") {
        setDriveAccounts(null);
        setOpen(false);
        const back = encodeURIComponent(`${window.location.pathname}${window.location.search}`);
        navigate(`/admin/connections?connect=${encodeURIComponent(result.adapter)}&back=${back}`);
        return;
      }
      if (result.status === "choose_account") {
        setDriveAccounts({ provider, accounts: result.accounts });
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
      toast.success(`Connected ${providerLabel(provider)}.`);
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
    if (isFormProvider(id)) {
      let entry = providers?.find((p) => p.provider === id && p.kind === "form");
      if (!entry && providers === null) {
        // Fail-open path: the initial providers fetch failed. Retry once —
        // the credential form is rendered from the runtime's field payload.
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
    await connectCloudDrive(id);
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
          {connecting ? "Connecting..." : "Connect storage"}
        </button>
      </ProjectActionGuardTooltip>
      {open && !projectGuard.disabled && (
        <ServicePickerModal
          connecting={connecting}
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
        <CloudDriveAccountModal
          provider={driveAccounts.provider}
          accounts={driveAccounts.accounts}
          connecting={connecting === driveAccounts.provider}
          onClose={() => !connecting && setDriveAccounts(null)}
          onSelect={(connectionId) => void connectCloudDrive(driveAccounts.provider, connectionId)}
        />
      )}
    </>
  );
}
