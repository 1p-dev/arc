/* eslint-disable react-refresh/only-export-components */
import { createContext, Suspense, useContext, type ReactNode } from "react";
import { useGatewayReadiness, type GatewayReadiness } from "@/gateway/useGatewayReadiness";
import { lazyWithRetry } from "@/lib/lazyWithRetry";

const ProvidersSection = lazyWithRetry(() =>
  import("@/components/settings/ProvidersSection").then((module) => ({
    default: module.ProvidersSection,
  })),
);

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

  // No credentials configured -- block with the same provider manager Settings uses.
  if (hasModels === false) {
    return (
      <div className="min-h-screen bg-background p-4 flex items-center justify-center">
        <div className="w-full max-w-4xl">
          <Suspense fallback={null}>
            <ProvidersSection onProviderAdded={readiness.recheck} />
          </Suspense>
        </div>
      </div>
    );
  }

  // Credentials available -- render the app. Model choice is handled by the
  // router/catalogue path, not by onboarding-specific defaults.
  return <>{children}</>;
}
