import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { BrowserRouter } from "react-router-dom";
import { RefreshCw } from "lucide-react";
import { GatewayContext } from "@/gateway/store";
import { useGatewayStatus } from "@/gateway/hooks";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";

// ---------------------------------------------------------------------------
// UpdateGate -- blocks the app until the platform-update walkthrough is done.
//
// Runs after BootstrapGate (onboarding must already be complete). Polls the
// update.status RPC -- the gate itself is boot-time in the plugin; this UI
// only reads persistent state (update-db.json) and renders a full-page chat
// with the main agent when an update is pending.
//
// There is no user-facing skip path: the walkthrough must run. The chat path
// runs the main-update skill which ends by recording the current version via
// site_admin(clear_update), after which polling flips pending=false and the
// gate opens.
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

  useEffect(() => {
    if (status !== "connected") return;
    void pollOnce();
  }, [status, pollOnce]);

  // Poll while the chat is visible so we pick up the skill's completion
  // (update-db.json bumped). Stop polling when cleared.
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

  return <UpdateChat snapshot={snapshot} />;
}

function UpdateChat({ snapshot }: { snapshot: UpdateStatus | null }) {
  const from = snapshot?.lastVersion ?? "?";
  const to = snapshot?.currentVersion ?? "?";

  return (
    <BrowserRouter>
      <div className="fixed inset-0 bg-background z-50 flex flex-col">
        <UpdateBanner from={from} to={to} />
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
      </div>
    </BrowserRouter>
  );
}

function UpdateBanner({ from, to }: { from: string; to: string }) {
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
            Your Easy installation runs on a server dedicated to you, so you&apos;re in full control of when updates happen. Follow the prompts below to apply these updates.
          </p>
        </div>
      </div>
    </div>
  );
}
