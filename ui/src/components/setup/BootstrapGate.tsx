import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { BrowserRouter } from "react-router-dom";
import { Loader2, Radio } from "lucide-react";
import { GatewayContext } from "@/gateway/store";
import { useGatewayStatus } from "@/gateway/hooks";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";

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
  const sawDisconnect = useRef(false);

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

  return (
    <BrowserRouter>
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
              Let's get you set up.
            </p>
          </div>
        }
      />
    </div>
    </BrowserRouter>
  );
}
