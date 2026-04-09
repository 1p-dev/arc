import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { BrowserRouter } from "react-router-dom";
import { AlertTriangle, Loader2, Radio, RefreshCw, ArrowLeft } from "lucide-react";
import { GatewayContext } from "@/gateway/store";
import { useGatewayStatus } from "@/gateway/hooks";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";
import type { RunCompleteInfo } from "@/hooks/useChatSync";
import { ProviderSetupScreen } from "./ProviderSetupScreen";
import { useReadiness } from "./OnboardingGate";

// ---------------------------------------------------------------------------
// BootstrapGate -- blocks the app until user onboarding is complete.
//
// After provider credentials are configured (OnboardingGate), this gate
// checks the server-side onboarding flag via onboarding.status (cached,
// instant). If the user hasn't been onboarded yet, it renders a full-page
// chat against the main agent with an auto-sent "hello" message to kick off
// the BOOTSTRAP.md conversation. Once the agent finishes and restarts the
// gateway, the page reloads and the flag is set -- normal app renders.
// ---------------------------------------------------------------------------

export function BootstrapGate({ children }: { children: ReactNode }) {
  const gw = useContext(GatewayContext);
  const [onboarded, setOnboarded] = useState<boolean | null>(null);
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
          setOnboarded(!!(res.ok && (res.payload as any)?.onboarded));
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
  if (onboarded === null) {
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
  const { recheck } = useReadiness();
  const sawDisconnect = useRef(false);
  const [providerError, setProviderError] = useState<string | null>(null);
  const [showProviderSetup, setShowProviderSetup] = useState(false);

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

  // User clicked "Reconnect provider" -- show the provider setup screen.
  const handleReconnect = useCallback(() => {
    setShowProviderSetup(true);
  }, []);

  // Provider setup succeeded -- clear error, recheck readiness, and reload.
  const handleProviderSuccess = useCallback(() => {
    setShowProviderSetup(false);
    setProviderError(null);
    recheck();
    window.location.replace("/");
  }, [recheck]);

  // User wants to go back from provider setup to the error screen.
  const handleBackFromSetup = useCallback(() => {
    setShowProviderSetup(false);
  }, []);

  // Show embedded ProviderSetupScreen when user chooses to reconnect.
  if (showProviderSetup) {
    return (
      <div className="fixed inset-0 bg-background z-50 flex flex-col">
        <div className="flex items-center gap-2 px-4 py-3 border-b border-border">
          <button
            type="button"
            onClick={handleBackFromSetup}
            className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            Back
          </button>
        </div>
        <div className="flex-1 overflow-auto">
          <ProviderSetupScreen
            recheck={recheck}
            onSuccess={handleProviderSuccess}
            embedded
          />
        </div>
      </div>
    );
  }

  return (
    <BrowserRouter>
    <div className="fixed inset-0 bg-background z-50 flex flex-col">
      {/* Persistent error banner -- shown when the LLM provider fails */}
      {providerError && (
        <BootstrapErrorBanner
          error={providerError}
          onRetry={() => window.location.replace("/")}
          onReconnect={handleReconnect}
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
    </div>
    </BrowserRouter>
  );
}

// ---------------------------------------------------------------------------
// Error banner shown persistently when the LLM provider fails during bootstrap.
// ---------------------------------------------------------------------------

function BootstrapErrorBanner({
  error,
  onRetry,
  onReconnect,
}: {
  error: string;
  onRetry: () => void;
  onReconnect: () => void;
}) {
  // Try to extract a concise message from JSON error bodies like
  // '400 {"type":"error","error":{"type":"invalid_request_error","message":"..."}}'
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
    <div className="border-b border-destructive/30 bg-destructive/5 px-4 py-4">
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
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-md border border-border bg-background hover:bg-accent transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Try again
          </button>
          <button
            type="button"
            onClick={onReconnect}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-md bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
          >
            Reconnect provider
          </button>
        </div>
      </div>
    </div>
  );
}
