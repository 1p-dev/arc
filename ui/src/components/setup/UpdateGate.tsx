import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { BrowserRouter } from "react-router-dom";
import { AlertTriangle, Loader2, RefreshCw, X } from "lucide-react";
import { GatewayContext } from "@/gateway/store";
import { useGatewayStatus } from "@/gateway/hooks";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";

// ---------------------------------------------------------------------------
// UpdateGate -- blocks the app until the platform-update walkthrough is done.
//
// Runs after BootstrapGate (onboarding must already be complete). Polls the
// update.status RPC -- the gate itself is boot-time in the plugin; this UI
// only reads persistent state (UPDATE.md + update-db.json) and renders a
// full-page chat with the main agent when an update is pending.
//
// Skip path: a visible "Skip update" button opens a confirmation dialog with
// a mandatory warning, then calls update.clear via RPC. The chat path runs
// the main-update skill which ends by updating update-db.json and deleting
// UPDATE.md, after which polling flips pending=false and the gate opens.
// ---------------------------------------------------------------------------

interface UpdateStatus {
  pending: boolean;
  lastVersion: string | null;
  currentVersion: string;
  clearedReason: string | null;
  disabledReason: string | null;
}

const POLL_INTERVAL_MS = 4000;

export function UpdateGate({ children }: { children: ReactNode }) {
  const gw = useContext(GatewayContext);
  const { status } = useGatewayStatus();
  const [probeDone, setProbeDone] = useState(false);
  const [pending, setPending] = useState(false);
  const [snapshot, setSnapshot] = useState<UpdateStatus | null>(null);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const pollOnce = useCallback(async () => {
    try {
      const res = await gw.request("update.status", {});
      if (res.ok) {
        const payload = res.payload as UpdateStatus;
        setSnapshot(payload);
        setPending(!!payload.pending);
      }
    } catch {
      // RPC may fail transiently during reconnect -- keep last known state.
    } finally {
      setProbeDone(true);
    }
  }, [gw]);

  // Initial probe once the gateway is connected.
  useEffect(() => {
    if (status !== "connected") return;
    void pollOnce();
  }, [status, pollOnce]);

  // Poll while the modal is visible so we pick up the skill's completion
  // (UPDATE.md deleted, update-db.json bumped). Stop polling when cleared.
  useEffect(() => {
    if (!pending) {
      if (pollTimer.current) {
        clearTimeout(pollTimer.current);
        pollTimer.current = null;
      }
      return;
    }
    const loop = () => {
      pollTimer.current = setTimeout(async () => {
        await pollOnce();
        if (pending) loop();
      }, POLL_INTERVAL_MS);
    };
    loop();
    return () => {
      if (pollTimer.current) {
        clearTimeout(pollTimer.current);
        pollTimer.current = null;
      }
    };
  }, [pending, pollOnce]);

  if (!probeDone) {
    return <>{children}</>;
  }

  if (!pending) {
    return <>{children}</>;
  }

  return <UpdateChat snapshot={snapshot} onCleared={() => setPending(false)} />;
}

// ---------------------------------------------------------------------------
// Full-page update chat with a persistent skip banner at the top.
// ---------------------------------------------------------------------------

function UpdateChat({
  snapshot,
  onCleared,
}: {
  snapshot: UpdateStatus | null;
  onCleared: () => void;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const from = snapshot?.lastVersion ?? "?";
  const to = snapshot?.currentVersion ?? "?";

  return (
    <BrowserRouter>
      <div className="fixed inset-0 bg-background z-50 flex flex-col">
        <UpdateBanner
          from={from}
          to={to}
          onSkip={() => setConfirmOpen(true)}
        />
        <ChatArtifactWorkspace
          agentName="main"
          autoSendMessage="The platform has been updated -- please walk me through the release notes."
          placeholder="Type a message..."
          centerOnEmpty
          hideAttachments
          hideVoiceCall
          welcomeMessage={
            <div className="w-full max-w-[795px] mx-auto px-3 pb-4 text-center">
              <h2 className="text-lg font-semibold text-foreground">
                Let&apos;s get you up to date
              </h2>
              <p className="text-sm text-muted-foreground mt-1 flex items-center justify-center gap-2 flex-wrap">
                <span>A new version of Easy is ready.</span>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-primary/10 text-primary text-xs font-semibold tabular-nums">
                  {from} <span aria-hidden="true">→</span> {to}
                </span>
              </p>
            </div>
          }
        />
        {confirmOpen && (
          <SkipConfirmModal
            onClose={() => setConfirmOpen(false)}
            onCleared={onCleared}
          />
        )}
      </div>
    </BrowserRouter>
  );
}

// ---------------------------------------------------------------------------
// Persistent banner with Skip button.
// ---------------------------------------------------------------------------

function UpdateBanner({
  from,
  to,
  onSkip,
}: {
  from: string;
  to: string;
  onSkip: () => void;
}) {
  return (
    <div className="border-b border-border bg-card px-4 py-3 shrink-0">
      <div className="max-w-3xl mx-auto flex items-center gap-3">
        <RefreshCw className="w-4 h-4 text-muted-foreground shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground flex items-center gap-2 flex-wrap">
            <span>Your platform is ready to update:</span>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-primary/10 text-primary text-xs font-semibold tabular-nums">
              {from} <span aria-hidden="true">→</span> {to}
            </span>
          </p>
          <p className="text-xs text-muted-foreground">
            Your Easy installation runs on a server dedicated to you, so you&apos;re in full control of when updates happen. Follow the prompts below to apply these updates, or skip for now.
          </p>
        </div>
        <button
          type="button"
          onClick={onSkip}
          className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border border-border bg-background hover:bg-accent transition-colors"
        >
          Skip update
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Skip confirmation modal (warning + confirm/cancel).
// ---------------------------------------------------------------------------

function SkipConfirmModal({
  onClose,
  onCleared,
}: {
  onClose: () => void;
  onCleared: () => void;
}) {
  const gw = useContext(GatewayContext);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleConfirm = useCallback(async () => {
    setSubmitting(true);
    setError(null);
    try {
      const res = await gw.request("update.clear", { reason: "user-skipped-via-ui" });
      if (!res.ok) {
        const msg = (res as { error?: { message?: string } }).error?.message
          ?? "Could not clear the update gate.";
        setError(msg);
        setSubmitting(false);
        return;
      }
      onCleared();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSubmitting(false);
    }
  }, [gw, onCleared]);

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50"
      onClick={(e) => { if (e.target === e.currentTarget && !submitting) onClose(); }}
    >
      <div className="bg-background border border-border rounded-xl w-full max-w-lg mx-4 shadow-lg">
        <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-border">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-5 h-5 text-destructive" />
            <h3 className="text-base font-semibold text-foreground">
              Skip this update?
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="px-6 pt-4 pb-2 space-y-3">
          <p className="text-sm text-foreground leading-relaxed">
            Skipping an update can leave the system in an unstable state.
            Features may misbehave or reference things that no longer exist.
          </p>
          <p className="text-sm text-muted-foreground leading-relaxed">
            The gate will be cleared for this version and the chat will close.
            You can always ask your main agent to catch you up later.
          </p>
          {error && (
            <div className="text-sm text-destructive bg-destructive/5 border border-destructive/30 rounded-xl px-3 py-2">
              {error}
            </div>
          )}
        </div>
        <div className="flex items-center justify-end gap-2 px-6 pb-5 pt-3">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border border-border bg-background hover:bg-accent transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={submitting}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-full bg-destructive text-destructive-foreground hover:bg-destructive/90 transition-colors disabled:opacity-50"
          >
            {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            Skip anyway
          </button>
        </div>
      </div>
    </div>
  );
}
