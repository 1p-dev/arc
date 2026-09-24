/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OnboardingGate, ReadinessProvider } from "@/components/setup/OnboardingGate";

// With no provider connected the instance has no model at all (the runtime
// names none rather than one written in code), and the UI never reaches the
// chat: `onboard.status` reports no credentials and the gate shows the same
// provider manager Settings uses. That is the whole no-provider path in the UI.
const mocks = vi.hoisted(() => ({
  hasModels: false as boolean | null,
  loading: false,
  recheck: vi.fn(),
}));

vi.mock("@/gateway/useGatewayReadiness", () => ({
  useGatewayReadiness: () => ({
    loading: mocks.loading,
    hasModels: mocks.hasModels,
    hasPlugin: true,
    error: null,
    recheck: mocks.recheck,
    forceSetup: vi.fn(),
  }),
}));

vi.mock("@/components/settings/ProvidersSection", () => ({
  ProvidersSection: ({ onProviderAdded }: { onProviderAdded?: () => void }) => (
    <div
      data-testid="providers-section"
      data-has-recheck={String(onProviderAdded === mocks.recheck)}
    />
  ),
}));

function renderGate() {
  return render(
    <ReadinessProvider>
      <OnboardingGate>
        <div data-testid="app">app</div>
      </OnboardingGate>
    </ReadinessProvider>,
  );
}

afterEach(() => {
  cleanup();
  mocks.hasModels = false;
  mocks.loading = false;
});

describe("OnboardingGate with no provider connected", () => {
  it("shows the provider setup, not the app", async () => {
    mocks.hasModels = false;
    renderGate();

    const providers = await screen.findByTestId("providers-section");
    // Connecting a provider re-runs the readiness check, which opens the app.
    expect(providers.dataset.hasRecheck).toBe("true");
    expect(screen.queryByTestId("app")).toBeNull();
  });

  it("opens the app once a provider is connected", () => {
    mocks.hasModels = true;
    renderGate();

    expect(screen.getByTestId("app")).toBeTruthy();
    expect(screen.queryByTestId("providers-section")).toBeNull();
  });

  it("renders nothing while the readiness probe is still out", () => {
    mocks.hasModels = null;
    renderGate();

    expect(screen.queryByTestId("app")).toBeNull();
    expect(screen.queryByTestId("providers-section")).toBeNull();
  });
});
