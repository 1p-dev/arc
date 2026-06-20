import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { BrowserRouter } from "react-router-dom";
import { AlertTriangle, Loader2, Radio, RefreshCw, X } from "lucide-react";
import { GatewayContext } from "@/gateway/store";
import { useGatewayStatus } from "@/gateway/hooks";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";
import type { RunCompleteInfo } from "@/hooks/useChatSync";
import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { isSafeUiPath } from "@/lib/safe-ui-path";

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
  // Seed from the localStorage hint so returning users skip the spinner.
  // Server response always overrides this; if the server says not done,
  // the hint is wiped immediately.
  const [onboarded, setOnboarded] = useState<boolean | null>(() =>
    loadOnboardedHint() ? true : null,
  );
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

  // Soft completion -- called when the bootstrap chat detects onboarding is
  // done. Drop the overlay and land on the homepage without a full reload:
  // the providers and live gateway connection above this gate stay mounted,
  // and the app (rendered as `children`, with its own router) mounts fresh.
  const handleOnboarded = useCallback((path?: string) => {
    saveOnboardedHint(true);
    // Honour the route the agent navigated to (its own session path, via
    // page.navigate). Set it before flipping so the app's router mounts there
    // -- resuming this chat in full-access mode, no reload, no reconnect. If no
    // path came through, leave the URL as-is (it's already this session).
    if (path && isSafeUiPath(path)) {
      try { window.history.replaceState(null, "", path); } catch { /* best-effort */ }
    }
    setOnboarded(true);
  }, []);

  // Still checking -- brief loading screen.
  if (onboarded === null) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background p-4">
        <div className="w-full max-w-md text-center">
          <div className="bg-card border border-border rounded-xl p-8 space-y-6">
            <div className="flex justify-center">
              <div className="w-16 h-16 rounded-lg bg-primary/10 flex items-center justify-center">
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

  // Not onboarded -- full-page bootstrap chat.
  return <BootstrapChat onOnboarded={handleOnboarded} />;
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
              Welcome to Easy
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

function BootstrapChat({ onOnboarded }: { onOnboarded: (path?: string) => void }) {
  const gw = useContext(GatewayContext);
  const { status } = useGatewayStatus();
  const sawDisconnect = useRef(false);
  const transitioned = useRef(false);
  const handoffArmed = useRef(false);
  const handoffPath = useRef<string | undefined>(undefined);
  const [providerError, setProviderError] = useState<string | null>(null);
  const [showModal, setShowModal] = useState(false);

  // Hand off to the app exactly once. No full reload: onboarding completes
  // while the gateway stays up, so we just drop the overlay (handleOnboarded
  // sets the URL to the navigated path and flips the gate, so the full app
  // remounts straight onto that chat); the live connection is reused.
  const finish = useCallback(() => {
    if (transitioned.current) return;
    transitioned.current = true;
    onOnboarded(handoffPath.current);
  }, [onOnboarded]);

  // The agent drives the hand-off: when it's done it calls the `page.navigate`
  // panel command (the same agent-driven navigation Site Assist uses), passing
  // its own chat URL. We don't move the overlay's router or flip mid-stream --
  // just record the target and arm it, so the turn (its marker write AND its
  // "where do you want to begin" opener) finishes first.
  const handlePageNavigate = useCallback((path: string) => {
    handoffPath.current = path;
    handoffArmed.current = true;
  }, []);

  // On the turn where the agent armed the hand-off, confirm the completion
  // marker really landed (defence-in-depth -- onboarding_complete sets it
  // first), give the opener a beat to read, then drop the overlay.
  const handleRunComplete = useCallback((info: RunCompleteInfo) => {
    if (!info.success) {
      if (info.error) setProviderError(info.error);
      return;
    }
    if (!handoffArmed.current) return;
    gw.request("onboarding.status", {})
      .then((res) => {
        const payload = res.payload as OnboardingStatusPayload | undefined;
        if (res.ok && payload?.onboarded) setTimeout(finish, 1500);
      })
      .catch(() => { /* stay on the chat; a manual refresh recovers */ });
  }, [gw, finish]);

  // Fallback: if the socket drops and reconnects (e.g. the gateway was
  // restarted for an unrelated reason) once setup is already saved, transition
  // softly -- still no full reload.
  useEffect(() => {
    if (status === "disconnected" || status === "connecting") {
      sawDisconnect.current = true;
    }
    if (sawDisconnect.current && status === "connected") {
      gw.request("onboarding.status", {})
        .then((res) => {
          const payload = res.payload as OnboardingStatusPayload | undefined;
          if (res.ok && payload?.onboarded) finish();
        })
        .catch(() => { /* stay on the chat; a manual refresh recovers */ });
    }
  }, [status, gw, finish]);

  return (
    <BrowserRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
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
        onPageNavigate={handlePageNavigate}
        welcomeMessage={
          <div className="w-full max-w-[795px] mx-auto px-3 pb-4 text-center">
            <h2 className="text-lg font-semibold text-foreground">
              Welcome to Easy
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
          {/* forceDefaultOnConnect: this is the first-run recovery modal -- adding a
              working provider must repoint the (broken) default model so the reload
              runs the onboarding chat on it, not the dead one. */}
          <ProvidersSection forceDefaultOnConnect />
        </div>
      </div>
    </div>
  );
}
