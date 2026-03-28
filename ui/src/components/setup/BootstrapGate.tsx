import { useContext, useEffect, useState, type ReactNode } from "react";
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
  const { status } = useGatewayStatus();
  const [onboarded, setOnboarded] = useState<boolean | null>(null);

  useEffect(() => {
    if (status !== "connected") return;
    gw.request("onboarding.status", {})
      .then((res) => {
        setOnboarded(!!(res.ok && (res.payload as any)?.onboarded));
      })
      .catch(() => {
        // If the RPC fails (old plugin, etc.) assume onboarded to avoid blocking.
        setOnboarded(true);
      });
  }, [status, gw]);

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

function BootstrapChat() {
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
