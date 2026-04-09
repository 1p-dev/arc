import { createContext, useContext, type ReactNode } from "react";
import { Loader2, Radio } from "lucide-react";
import { useGatewayReadiness, type GatewayReadiness } from "@/gateway/useGatewayReadiness";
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

// ---------------------------------------------------------------------------
// Gate
// ---------------------------------------------------------------------------

export function OnboardingGate({ children }: { children: ReactNode }) {
  const readiness = useGatewayReadiness();
  const { loading, hasModels } = readiness;

  // Still probing -- show a brief loading state.
  if (loading || hasModels === null) {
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
            <div className="w-16 h-16 rounded-2xl bg-primary/10 flex items-center justify-center">
              <Radio className="w-8 h-8 text-primary" />
            </div>
          </div>
          <div>
            <h2 className="text-lg font-semibold text-foreground">
              Checking gateway
            </h2>
            <p className="text-sm text-muted-foreground mt-1">
              Verifying model providers&hellip;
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
