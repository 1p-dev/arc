import { useEffect, useRef, useState, type ReactNode } from "react";
import { Loader2, Radio, RefreshCw } from "lucide-react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { isConfigured, loadConfig } from "@/gateway/settings";
import { SetupForm } from "./SetupForm";
import { PairingPrompt } from "./PairingPrompt";
import { ConnectionStatus } from "./ConnectionStatus";
import { ErrorDetail } from "./setupErrors";

const STEPS = [
  { key: "connecting", label: "Opening connection" },
  { key: "challenge", label: "Receiving challenge" },
  { key: "authenticating", label: "Authenticating" },
] as const;

function stepIndex(status: string): number {
  const idx = STEPS.findIndex((s) => s.key === status);
  return idx === -1 ? 0 : idx;
}

function ConnectingScreen({ showError }: { showError?: string | null }) {
  const gateway = useGateway();
  const { status, error } = useGatewayStatus();
  const current = stepIndex(status);

  // Stick to the last error during retry cycles so the UI doesn't blink
  // between error → connecting → error every 2 seconds.
  const lastErrorRef = useRef<string | null>(null);
  const rawError = showError ?? error;
  if (rawError) lastErrorRef.current = rawError;
  if (status === "connected") lastErrorRef.current = null;
  const displayError = rawError ?? (status === "connecting" || status === "challenge" || status === "authenticating" ? lastErrorRef.current : null);

  // Auto-retry on error when we have saved config
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (status === "error" && isConfigured()) {
      retryTimer.current = setTimeout(() => {
        const config = loadConfig();
        gateway.connect(config);
      }, 2000);
    }
    return () => {
      if (retryTimer.current) clearTimeout(retryTimer.current);
    };
  }, [status, gateway]);

  return (
    <div className="min-h-screen flex items-center justify-center bg-background p-4">
      <div className="w-full max-w-md text-center">
        <div className="bg-card border border-border rounded-xl p-8 space-y-6">
          {/* Icon */}
          <div className="flex justify-center">
            <div className="w-16 h-16 rounded-2xl bg-primary/10 flex items-center justify-center">
              <Radio className="w-8 h-8 text-primary" />
            </div>
          </div>

          {/* Title */}
          <div>
            <h2 className="text-lg font-semibold text-foreground">
              {displayError ? "Connection failed" : "Connecting to Gateway"}
            </h2>
            <p className="text-sm text-muted-foreground mt-1">
              {displayError
                ? "Retrying automatically\u2026"
                : "Establishing a secure connection\u2026"}
            </p>
          </div>

          {/* Step indicators (hidden during error/retry) */}
          {!displayError && (
            <div className="space-y-3 text-left">
              {STEPS.map((step, i) => {
                const done = i < current;
                const active = i === current;
                return (
                  <div key={step.key} className="flex items-center gap-3">
                    <div className="w-5 h-5 flex items-center justify-center shrink-0">
                      {done ? (
                        <span className="w-2 h-2 rounded-full bg-green-500" />
                      ) : active ? (
                        <Loader2 className="w-4 h-4 animate-spin text-primary" />
                      ) : (
                        <span className="w-2 h-2 rounded-full bg-border" />
                      )}
                    </div>
                    <span
                      className={`text-sm ${
                        active
                          ? "text-foreground font-medium"
                          : done
                            ? "text-muted-foreground"
                            : "text-muted-foreground/50"
                      }`}
                    >
                      {step.label}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {/* Error + retry spinner */}
          {displayError && (
            <div className="space-y-4">
              <ErrorDetail error={displayError} />
              <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                Retrying&hellip;
              </div>
            </div>
          )}

          {/* Live status (when not in error) */}
          {!displayError && <ConnectionStatus status={status} error={null} />}

          {/* Cancel -- takes user back to login form */}
          <button
            onClick={() => gateway.disconnect()}
            className="px-4 py-2 rounded-lg border border-border text-sm font-medium hover:bg-accent transition-colors"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

export function SetupGate({ children }: { children: ReactNode }) {
  const { status, error } = useGatewayStatus();

  // Track whether the app has been fully mounted at least once.
  // After the first successful connection we keep children in the DOM during
  // reconnects (hidden behind an overlay) so that hooks, polling intervals,
  // and subscriptions are not torn down and rebuilt from scratch.  This
  // prevents the request stampede that made the UI sluggish after reconnect.
  const [appMounted, setAppMounted] = useState(false);

  // On reload with saved credentials, skip the full ConnectingScreen and
  // render children optimistically behind a lightweight overlay.
  const [hadCredentials] = useState(() => isConfigured());

  // If the optimistic path hits a connection error, fall back to the
  // ConnectingScreen which shows detailed error info and handles retries.
  const [optimisticFailed, setOptimisticFailed] = useState(false);

  useEffect(() => {
    if (status === "connected") {
      setAppMounted(true);
      setOptimisticFailed(false);
    }
  }, [status]);

  useEffect(() => {
    if (hadCredentials && !appMounted && status === "error") {
      setOptimisticFailed(true);
    }
  }, [hadCredentials, appMounted, status]);

  const isHandshaking =
    status === "reconnecting" ||
    status === "connecting" ||
    status === "challenge" ||
    status === "authenticating";

  // Show lightweight overlay when reconnecting after a previous connection,
  // or on reload with saved credentials (skips the step-by-step screen).
  const showOverlay =
    (appMounted || (hadCredentials && !optimisticFailed)) && isHandshaking;

  // Connected or reconnecting with overlay -- keep children in a stable
  // tree position so React doesn't remount them (which would wipe component
  // state like ProviderSetupScreen's "restarting" phase).
  if (status === "connected" || showOverlay) {
    return (
      <>
        <div className={showOverlay ? "pointer-events-none opacity-40" : undefined}>
          {children}
        </div>
        {showOverlay && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80">
            <ReconnectingBanner isInitial={!appMounted} />
          </div>
        )}
      </>
    );
  }

  // Pairing required -- show pairing prompt
  if (status === "pairing-required") {
    return <PairingPrompt />;
  }

  // First-time connecting (no saved credentials) -- show step-by-step screen
  if (isHandshaking) {
    return <ConnectingScreen />;
  }

  // Have saved credentials but connection errored -- show error with auto-retry
  if (isConfigured()) {
    return <ConnectingScreen showError={status === "error" ? error : null} />;
  }

  // Not configured -- show setup form
  return <SetupForm initialError={status === "error" ? error : null} />;
}

/** Lightweight overlay shown over the (still-mounted) app during reconnect. */
function ReconnectingBanner({ isInitial }: { isInitial?: boolean }) {
  return (
    <div className="w-full max-w-xs text-center">
      <div className="bg-card border border-border rounded-xl p-6 space-y-4 shadow-lg">
        <div className="flex justify-center">
          <Loader2 className="w-6 h-6 animate-spin text-primary" />
        </div>
        <div>
          <h2 className="text-sm font-semibold text-foreground">
            {isInitial ? "Connecting" : "Gateway Restarting"}
          </h2>
          <p className="text-xs text-muted-foreground mt-1">
            {isInitial
              ? "Establishing connection\u2026"
              : "Reconnecting automatically\u2026"}
          </p>
        </div>
      </div>
    </div>
  );
}
