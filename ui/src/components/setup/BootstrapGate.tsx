import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { BrowserRouter } from "react-router-dom";
import { AlertTriangle, Loader2, Radio, RefreshCw, X } from "lucide-react";
import { GatewayContext } from "@/gateway/store";
import { useGatewayStatus } from "@/gateway/hooks";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";
import type { RunCompleteInfo } from "@/hooks/useChatSync";
import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { BrandingSetupModal } from "@/components/branding/BrandingSettingsForm";

type OnboardingStatusPayload = {
  onboarded?: boolean;
};

// ---------------------------------------------------------------------------
// BootstrapGate -- blocks the app until user onboarding is complete.
//
// After provider credentials are configured (OnboardingGate), this gate
// checks the server-side onboarding flag via onboarding.status. The server
// is authoritative; localStorage is only a render-fast hint so returning
// users skip a frame of "Starting up..." spinner. If the cached hint
// disagrees with the server, the cache is wiped and the gate engages.
// Once the gate is engaged it never re-reads the cache -- only the server
// can clear it.
// ---------------------------------------------------------------------------

const ONBOARDED_CACHE_KEY = "oc:onboarded";

function loadOnboardedHint(): boolean {
  try {
    return localStorage.getItem(ONBOARDED_CACHE_KEY) === "true";
  } catch { return false; }
}

function saveOnboardedHint(value: boolean): void {
  try {
    if (value) localStorage.setItem(ONBOARDED_CACHE_KEY, "true");
    else localStorage.removeItem(ONBOARDED_CACHE_KEY);
  } catch { /* best-effort */ }
}

export function BootstrapGate({ children }: { children: ReactNode }) {
  const gw = useContext(GatewayContext);
  const { settings, ready: siteSettingsReady } = useSiteSettings();
  // Seed from the localStorage hint so returning users skip the spinner.
  // Server response always overrides this; if the server says not done,
  // the hint is wiped immediately.
  const [onboarded, setOnboarded] = useState<boolean | null>(() =>
    loadOnboardedHint() ? true : null,
  );
  const [brandGatePassed, setBrandGatePassed] = useState(false);
  const checked = useRef(false);

  // One-shot check -- no reactive status subscription to avoid re-renders
  // during streaming. The gateway is already connected (OnboardingGate
  // passed), so we poll until the RPC succeeds.
  useEffect(() => {
    if (checked.current) return;
    let cancelled = false;

    const check = () => {
      gw.request("onboarding.status", {})
        .then((res) => {
          if (cancelled) return;
          checked.current = true;
          const payload = res.payload as OnboardingStatusPayload | undefined;
          const serverSaysOnboarded = !!(res.ok && payload?.onboarded);
          // Server is authoritative -- update both state and the cached hint.
          saveOnboardedHint(serverSaysOnboarded);
          setOnboarded(serverSaysOnboarded);
        })
        .catch(() => {
          // Retry after a short delay -- gateway might still be starting.
          if (!cancelled) setTimeout(check, 500);
        });
    };
    check();

    return () => { cancelled = true; };
  }, [gw]);

  // Still checking -- brief loading screen.
  if (onboarded === null || !siteSettingsReady) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background p-4">
        <div className="w-full max-w-md text-center">
          <div className="bg-card border border-border rounded-xl p-8 space-y-6">
            <div className="flex justify-center">
              <div className="w-16 h-16 rounded-2xl bg-primary/10 flex items-center justify-center">
                <Radio className="w-8 h-8 text-primary" />
              </div>
            </div>
            <div>
              <h2 className="text-lg font-semibold text-foreground">
                Starting up
              </h2>
              <p className="text-sm text-muted-foreground mt-1">
                One moment&hellip;
              </p>
            </div>
            <div className="flex items-center justify-center">
              <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Onboarded -- render the normal app.
  if (onboarded) {
    return <>{children}</>;
  }

  if (!settings.brandingCompletedAt && !brandGatePassed) {
    return <BrandingSetupModal onComplete={() => setBrandGatePassed(true)} />;
  }

  // Not onboarded -- full-page bootstrap chat.
  return <BootstrapChat />;
}

// ---------------------------------------------------------------------------
// Full-page onboarding chat -- no sidebar, no nav, auto-sends "hello".
// ---------------------------------------------------------------------------

/** Test route: renders the bootstrap chat inside the existing router (no gate check). */
export function TestBootstrapChat() {
  return (
    <div className="fixed inset-0 bg-background z-50 flex flex-col">
      <ChatArtifactWorkspace
        agentName="main"
        autoSendMessage="Hello, where do I begin?"
        placeholder="Type a message..."
        centerOnEmpty
        hideAttachments
        hideVoiceCall
        welcomeMessage={
          <div className="w-full max-w-[795px] mx-auto px-3 pb-4 text-center">
            <h2 className="text-lg font-semibold text-foreground">
              Welcome to Agency
            </h2>
            <p className="text-sm text-muted-foreground mt-1">
              Let's get you set up. (TEST MODE)
            </p>
          </div>
        }
      />
    </div>
  );
}

function BootstrapChat() {
  const { status } = useGatewayStatus();
  const sawDisconnect = useRef(false);
  const [providerError, setProviderError] = useState<string | null>(null);
  const [showModal, setShowModal] = useState(false);

  // When the gateway restarts after onboarding completes, the WS drops then
  // reconnects. On reconnect, reload to "/" so the gate re-checks and renders
  // the normal app.
  useEffect(() => {
    if (status === "disconnected" || status === "connecting") {
      sawDisconnect.current = true;
    }
    if (sawDisconnect.current && status === "connected") {
      window.location.replace("/");
    }
  }, [status]);

  // Detect provider errors from the onboarding chat run.
  const handleRunComplete = useCallback((info: RunCompleteInfo) => {
    if (!info.success && info.error) {
      setProviderError(info.error);
    }
  }, []);

  return (
    <BrowserRouter>
    <div className="fixed inset-0 bg-background z-50 flex flex-col">
      {providerError && (
        <BootstrapErrorBanner
          error={providerError}
          onRetry={() => window.location.replace("/")}
          onManageProviders={() => setShowModal(true)}
        />
      )}
      <ChatArtifactWorkspace
        agentName="main"
        autoSendMessage="Hello, where do I begin?"
        placeholder="Type a message..."
        centerOnEmpty
        hideAttachments
        hideVoiceCall
        onRunComplete={handleRunComplete}
        welcomeMessage={
          <div className="w-full max-w-[795px] mx-auto px-3 pb-4 text-center">
            <h2 className="text-lg font-semibold text-foreground">
              Welcome to Agency
            </h2>
            <p className="text-sm text-muted-foreground mt-1">
              Let's get you set up.
            </p>
          </div>
        }
      />
      {showModal && (
        <ProviderFixModal onClose={() => setShowModal(false)} />
      )}
    </div>
    </BrowserRouter>
  );
}

// ---------------------------------------------------------------------------
// Error banner -- persistent strip at the top of the bootstrap screen.
// ---------------------------------------------------------------------------

function BootstrapErrorBanner({
  error,
  onRetry,
  onManageProviders,
}: {
  error: string;
  onRetry: () => void;
  onManageProviders: () => void;
}) {
  let displayError = error;
  const jsonStart = error.indexOf("{");
  if (jsonStart > 0) {
    try {
      const parsed = JSON.parse(error.slice(jsonStart));
      const inner = parsed?.error?.message ?? parsed?.message;
      if (typeof inner === "string") displayError = inner;
    } catch { /* use raw */ }
  }

  return (
    <div className="border-b border-destructive/30 bg-destructive/5 px-4 py-4 shrink-0">
      <div className="max-w-2xl mx-auto space-y-3">
        <div className="flex items-start gap-3">
          <AlertTriangle className="w-5 h-5 text-destructive shrink-0 mt-0.5" />
          <div className="space-y-1 min-w-0">
            <p className="text-sm font-medium text-destructive">
              Your AI provider returned an error
            </p>
            <p className="text-sm text-muted-foreground break-words">
              {displayError}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 pl-8">
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border border-border bg-background hover:bg-accent transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Try again
          </button>
          <button
            type="button"
            onClick={onManageProviders}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-full bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
          >
            Manage providers
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Provider fix modal -- instructions + ProvidersSection in a centred dialog.
// ---------------------------------------------------------------------------

function ProviderFixModal({ onClose }: { onClose: () => void }) {
  return (
    <div
      className="fixed inset-0 z-[100] flex items-start justify-center bg-black/50 overflow-y-auto py-8"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="bg-background border border-border rounded-xl w-full max-w-lg mx-4 shadow-lg">
        {/* Header */}
        <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-border">
          <h3 className="text-base font-semibold text-foreground">
            Fix your provider connection
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Instructions */}
        <div className="px-6 pt-4 pb-2">
          <p className="text-sm text-muted-foreground leading-relaxed">
            Your AI provider credentials may have expired or been revoked.
            Use the controls below to <strong className="text-foreground">test</strong> your
            connection, <strong className="text-foreground">refresh</strong> an expired
            token, or <strong className="text-foreground">remove</strong> a broken provider
            and add a new one.
          </p>
          <p className="text-sm text-muted-foreground leading-relaxed mt-2">
            Once fixed, close this dialog and press <strong className="text-foreground">Try again</strong>.
          </p>
        </div>

        {/* ProvidersSection */}
        <div className="px-4 pb-5 pt-2">
          <ProvidersSection />
        </div>
      </div>
    </div>
  );
}
