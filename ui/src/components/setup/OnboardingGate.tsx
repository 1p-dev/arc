/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useRef, useState, type ReactNode } from "react";
import { useGatewayReadiness, type GatewayReadiness } from "@/gateway/useGatewayReadiness";
import { ProviderSetupScreen } from "./ProviderSetupScreen";
import { RoutingDefaultsStep } from "./RoutingDefaultsStep";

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

  // True once THIS session showed the provider-setup screen: the user is a
  // fresh install mid-onboarding, so when credentials appear we offer the
  // model-defaults step before the app. Existing instances (hasModels true
  // from the first probe) never see it -- their routing is whatever they
  // configured, and the step lives on in Settings -> Models anyway.
  const wentThroughSetup = useRef(false);
  const [routingStepDone, setRoutingStepDone] = useState(false);

  // Still probing -- ConnectionManager shows the "Checking gateway" card.
  if (loading || hasModels === null) {
    return null;
  }

  // No credentials configured -- block with provider setup.
  if (hasModels === false) {
    wentThroughSetup.current = true;
    return <ProviderSetupScreen recheck={readiness.recheck} />;
  }

  // First provider just connected during onboarding: one simple, skippable
  // "choose your model defaults" step (new users don't know routing exists).
  if (wentThroughSetup.current && !routingStepDone) {
    return <RoutingDefaultsStep onDone={() => setRoutingStepDone(true)} />;
  }

  // Credentials available -- render the app.
  return <>{children}</>;
}
