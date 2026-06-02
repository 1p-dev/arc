/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Radio } from "lucide-react";
import { useGatewayReadiness, type GatewayReadiness } from "@/gateway/useGatewayReadiness";
import { useGateway } from "@/gateway/hooks";
import { EasyLoader } from "@/components/EasyLoader";
import { ProviderSetupScreen } from "./ProviderSetupScreen";

// ---------------------------------------------------------------------------
// Readiness context -- lets children (e.g. PluginBanner) read the state.
// ---------------------------------------------------------------------------

const ReadinessContext = createContext<GatewayReadiness>({
  loading: true,
  hasModels: null,
  hasPlugin: null,
  error: null,
  recheck: () => {},
  forceSetup: () => {},
});

export function useReadiness(): GatewayReadiness {
  return useContext(ReadinessContext);
}

type OnboardingStatusPayload = {
  onboarded?: boolean;
};

// ---------------------------------------------------------------------------
// Gate
// ---------------------------------------------------------------------------

export function OnboardingGate({ children }: { children: ReactNode }) {
  const readiness = useGatewayReadiness();
  const gateway = useGateway();
  const { loading, hasModels } = readiness;
  const [onboarded, setOnboarded] = useState<boolean | null>(null);

  useEffect(() => {
    if (loading || hasModels === null || gateway.status !== "connected") return;
    let cancelled = false;
    gateway.request("onboarding.status", {})
      .then((res) => {
        if (cancelled) return;
        const payload = res.payload as OnboardingStatusPayload | undefined;
        setOnboarded(res.ok ? !!payload?.onboarded : true);
      })
      .catch(() => {
        if (!cancelled) setOnboarded(true);
      });
    return () => { cancelled = true; };
    // Depend on gateway.status (not gateway) so the effect re-runs when the
    // WebSocket transitions from "connecting" to "connected". useGateway()
    // returns a stable object reference with a mutable status field; depending
    // on the whole object means React's dep comparison sees no change and the
    // effect never re-fires, leaving onboarded=null → CheckingScreen stuck.
  }, [gateway, gateway.status, loading, hasModels]);

  // Still probing -- show a brief loading state.
  if (loading || hasModels === null || onboarded === null) {
    return <CheckingScreen />;
  }

  // No credentials configured -- block with provider setup.
  if (hasModels === false) {
    return (
      <ReadinessContext.Provider value={readiness}>
        <ProviderSetupScreen recheck={readiness.recheck} />
      </ReadinessContext.Provider>
    );
  }

  // Credentials available -- render the app.
  return (
    <ReadinessContext.Provider value={readiness}>
      {children}
    </ReadinessContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// Tiny loading screen shown while we probe onboard.status
// ---------------------------------------------------------------------------

function CheckingScreen() {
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
              Checking gateway
            </h2>
            <p className="text-sm text-muted-foreground mt-1">
              Verifying Connection&hellip;
            </p>
          </div>
          <div className="flex items-center justify-center">
            <EasyLoader size={22} label="Checking gateway" />
          </div>
        </div>
      </div>
    </div>
  );
}