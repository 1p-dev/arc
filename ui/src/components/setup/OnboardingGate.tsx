/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, type ReactNode } from "react";
import { useGatewayReadiness, type GatewayReadiness } from "@/gateway/useGatewayReadiness";
import { ProviderSetupScreen } from "./ProviderSetupScreen";

// ---------------------------------------------------------------------------
// Readiness context -- lifted above both the gates and the ConnectionManager so
// there is a single readiness probe shared by everyone (the manager needs it to
// drive the "verifying" phase; children read it via useReadiness()).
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

export function ReadinessProvider({ children }: { children: ReactNode }) {
  const readiness = useGatewayReadiness();
  return <ReadinessContext.Provider value={readiness}>{children}</ReadinessContext.Provider>;
}

// ---------------------------------------------------------------------------
// Gate -- once the gateway is connected, decide between the readiness probe
// (handled as the "verifying" phase by ConnectionManager), provider setup, and
// the app. While the probe is in flight we render nothing; the manager's
// overlay covers the gap so we don't mount the whole app behind it.
// ---------------------------------------------------------------------------

export function OnboardingGate({ children }: { children: ReactNode }) {
  const readiness = useReadiness();
  const { loading, hasModels } = readiness;

  // Still probing -- ConnectionManager shows the "Checking gateway" card.
  if (loading || hasModels === null) {
    return null;
  }

  // No credentials configured -- block with provider setup.
  if (hasModels === false) {
    return <ProviderSetupScreen recheck={readiness.recheck} />;
  }

  // Credentials available -- render the app. The onboarding model-defaults /
  // routing step was removed deliberately: connecting a provider already seeds
  // a sensible default model, and routing lives on in Settings -> Models.
  return <>{children}</>;
}
